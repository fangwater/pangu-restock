package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
	"time"
)

func validDate(date string) bool { _, err := time.Parse("2006-01-02", date); return err == nil }
func problem(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	output(w, map[string]any{"status": code, "error": msg})
}

// Only the pre-registered client may issue a 2-minute bearer token. No key URL
// or algorithm is selected by an incoming token.
func verifyClient(header string, key ed25519.PublicKey, now int64) bool {
	return verifyIssuer(header, key, now, "workbuddy")
}

func verifyIssuer(header string, key ed25519.PublicKey, now int64, issuer string) bool {
	if len(key) != ed25519.PublicKeySize || len(header) > 2048 || !strings.HasPrefix(header, "Bearer ") {
		return false
	}
	parts := strings.Split(strings.TrimPrefix(header, "Bearer "), ".")
	if len(parts) != 3 {
		return false
	}
	decode := base64.RawURLEncoding.DecodeString
	sig, err := decode(parts[2])
	if err != nil || !ed25519.Verify(key, []byte(parts[0]+"."+parts[1]), sig) {
		return false
	}
	h, e1 := decode(parts[0])
	b, e2 := decode(parts[1])
	var meta struct{ Alg, Typ string }
	var claims struct {
		Iss, Aud string
		Iat, Exp int64
	}
	if e1 != nil || e2 != nil || json.Unmarshal(h, &meta) != nil || json.Unmarshal(b, &claims) != nil {
		return false
	}
	return meta.Alg == "EdDSA" && meta.Typ == "JWT" && claims.Iss == issuer && claims.Aud == "pangu-restock:snapshots" && claims.Iat > now-120 && claims.Iat <= now+15 && claims.Exp > now && claims.Exp > claims.Iat && claims.Exp-claims.Iat <= 120
}

func (s *server) apiRoutes() http.Handler {
	worker := http.NewServeMux()
	worker.HandleFunc("GET /api/v1/pipeline/base", s.state)
	worker.HandleFunc("GET /api/v1/pipeline/vessels", s.vessels)
	worker.HandleFunc("GET /api/v1/pipeline/containers", s.purchaseIndex)
	worker.HandleFunc("POST /api/v1/pipeline/claim", s.claim)
	worker.HandleFunc("POST /api/v1/pipeline/fail", s.failJob)
	worker.HandleFunc("GET /api/v1/snapshots/{date}", s.importStatus)
	worker.HandleFunc("POST /api/v1/snapshots/validate", s.importRequest)
	worker.HandleFunc("PUT /api/v1/snapshots/{date}", s.importRequest)
	m := http.NewServeMux()
	m.HandleFunc("GET /api/v1/files", s.fileList)
	m.HandleFunc("GET /api/v1/snapshots", s.history)
	m.HandleFunc("POST /api/v1/files", s.uploadFile)
	m.HandleFunc("GET /api/v1/files/{id}", s.fileStatus)
	m.HandleFunc("POST /api/v1/snapshots/validate", s.importRequest)
	m.HandleFunc("PUT /api/v1/snapshots/{date}", s.importRequest)
	m.HandleFunc("GET /api/v1/snapshots/{date}", s.importStatus)
	// Keep large requests bounded even if several jobs submit at once.
	slots := make(chan struct{}, 1)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/openapi.json" && r.Method == "GET" {
			body, _ := assets.ReadFile("openapi.json")
			w.Header().Set("Content-Type", "application/json")
			w.Write(body)
			return
		}
		router := m
		r.Header.Del("X-Publisher")
		if verifyIssuer(r.Header.Get("Authorization"), workerKey(), time.Now().Unix(), "hk-restock") {
			router = worker
			r.Header.Set("X-Publisher", "hk-restock")
		} else if !verifyClient(r.Header.Get("Authorization"), s.clientKey, time.Now().Unix()) {
			w.Header().Set("WWW-Authenticate", `Bearer realm="restock-snapshots"`)
			problem(w, 401, "授权无效或已过期")
			return
		}
		if _, pattern := router.Handler(r); pattern == "" {
			problem(w, 404, "接口不存在")
			return
		}
		if r.Method == "PUT" || r.Method == "POST" {
			select {
			case slots <- struct{}{}:
				defer func() { <-slots }()
			case <-r.Context().Done():
				return
			}
		}
		router.ServeHTTP(w, r)
	})
}
