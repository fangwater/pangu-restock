package main

import (
	"context"
	"crypto/ed25519"
	"database/sql"
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path"
	"slices"
	"strings"
	"syscall"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
)

//go:embed openapi.json schemas/snapshot.schema.json web/index.html web/assets
var assets embed.FS

var revision = "development"

type server struct {
	db        *sql.DB
	admins    []string
	dir       string
	clientKey ed25519.PublicKey
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	db, err := sql.Open("pgx", os.Getenv("DATABASE_URL"))
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(8)
	key, err := base64.StdEncoding.DecodeString(os.Getenv("RESTOCK_WORKBUDDY_PUBLIC_KEY"))
	if err != nil || len(key) != ed25519.PublicKeySize {
		log.Fatal("invalid WorkBuddy public key")
	}
	dir := os.Getenv("RESTOCK_UPLOADS")
	if dir == "" {
		dir = "/var/lib/pangu-restock/uploads"
	}
	app := server{db, strings.Fields(os.Getenv("RESTOCK_ADMINS")), dir, key}
	if len(app.admins) == 0 || app.dir == "" || os.Getenv("DATABASE_URL") == "" {
		log.Fatal("missing restock configuration")
	}
	if err = os.MkdirAll(app.dir, 0700); err != nil {
		log.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, schema+jobSchema); err != nil {
		log.Fatal(err)
	}
	go app.modelLoop(ctx)
	addr := os.Getenv("RESTOCK_ADDR")
	if addr == "" {
		addr = "127.0.0.1:18132"
	}
	h := http.Server{Addr: addr, Handler: app.routes(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 2 * time.Minute, WriteTimeout: 3 * time.Minute, IdleTimeout: 60 * time.Second}
	go func() {
		<-ctx.Done()
		c, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		_ = h.Shutdown(c)
	}()
	if err = h.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

func output(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if err := json.NewEncoder(w).Encode(v); err != nil {
		log.Printf("encode response: %v", err)
	}
}
func failure(w http.ResponseWriter, err error) {
	log.Printf("restock operation failed: %T", err)
	problem(w, 500, "备货数据读写失败")
}

func (s *server) routes() http.Handler {
	api := s.apiRoutes()
	web, _ := fs.Sub(assets, "web")
	static := http.FileServerFS(web)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'")
		if r.URL.Path == "/api/health" && r.Method == "GET" {
			if err := s.db.PingContext(r.Context()); err != nil {
				problem(w, 503, "数据库连接失败")
				return
			}
			output(w, map[string]string{"status": "ok", "revision": revision})
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/v1/") {
			api.ServeHTTP(w, r)
			return
		}
		user, role := r.Header.Get("X-Restock-User"), r.Header.Get("X-Pangu-Role")
		admin := role == "admin" && slices.Contains(s.admins, user)
		if user == "" || (!admin && role != "read" && role != "simulate") {
			problem(w, 403, "无备货访问权限")
			return
		}
		if r.URL.Path == "/api/forecast" {
			s.saveForecast(w, r, admin)
			return
		}
		if r.URL.Path == "/api/refresh" {
			s.refresh(w, r, admin)
			return
		}
		if r.Method != "GET" && r.Method != "HEAD" {
			problem(w, 405, "仅支持读取")
			return
		}
		if r.URL.Path == "/api/state/version" {
			var id, version int64
			var ready bool
			err := s.db.QueryRowContext(r.Context(), `SELECT coalesce(st.current_id,0),f.version, m.id IS NOT NULL FROM restock_state st
            JOIN restock_forecast f ON f.id=1 LEFT JOIN restock_model m
            ON m.snapshot_id=st.current_id AND m.rules_version=f.version AND m.revision=$1 WHERE st.id=1`, revision).Scan(&id, &version, &ready)
			if err != nil {
				failure(w, err)
				return
			}
			output(w, object{"id": id, "version": version, "ready": ready})
			return
		}
		if r.URL.Path == "/api/state" {
			if admin {
				w.Header().Set("X-Restock-Forecast", "1")
			}
			if admin && len(workerKey()) > 0 {
				w.Header().Set("X-Restock-Refresh", "1")
			}
			if admin || role == "simulate" {
				w.Header().Set("X-Restock-Simulate", "1")
			}
			s.state(w, r)
			return
		}
		p := path.Clean(r.URL.Path)
		if p != "/" && p != "/index.html" && (!strings.HasPrefix(p, "/assets/") || path.Base(p) == "data.js" || strings.HasSuffix(r.URL.Path, "/")) {
			http.NotFound(w, r)
			return
		}
		if p != "/" {
			info, err := fs.Stat(web, p[1:])
			if err != nil || info.IsDir() {
				http.NotFound(w, r)
				return
			}
		}
		static.ServeHTTP(w, r)
	})
}
