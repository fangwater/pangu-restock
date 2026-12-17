package main

import (
	"bytes"
	"crypto/ed25519"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func testDB(t *testing.T) *sql.DB {
	t.Helper()
	url := os.Getenv("RESTOCK_TEST_DATABASE")
	if url == "" {
		t.Skip("no disposable database configured")
	}
	db, err := sql.Open("pgx", url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	db.SetMaxOpenConns(1)
	var name string
	if err = db.QueryRow("select current_database()").Scan(&name); err != nil || !strings.HasPrefix(name, "pangu_restock_test_") {
		t.Fatal("requires test database", err)
	}
	if _, err = db.Exec("CREATE TEMP TABLE scope_check(id int); SET search_path TO pg_temp;" + schema); err != nil {
		t.Fatal(err)
	}
	return db
}

func token(priv ed25519.PrivateKey, now int64) string {
	enc := base64.RawURLEncoding.EncodeToString
	b := enc([]byte(`{"alg":"EdDSA","typ":"JWT"}`)) + "." + enc([]byte(fmt.Sprintf(`{"iss":"workbuddy","aud":"pangu-restock:snapshots","iat":%d,"exp":%d}`, now, now+120)))
	return "Bearer " + b + "." + enc(ed25519.Sign(priv, []byte(b)))
}
func TestAuth(t *testing.T) {
	k, p, _ := ed25519.GenerateKey(nil)
	other, _, _ := ed25519.GenerateKey(nil)
	jwt := token(p, 1000)
	if !verifyClient(jwt, k, 1000) || verifyClient(jwt, other, 1000) || verifyClient(jwt, k, 1120) || verifyClient(jwt, k, 500) || verifyClient(jwt+"A", k, 1000) {
		t.Fatal("JWT constraints")
	}
}

func TestValidation(t *testing.T) {
	valid, errs := validate(fixture)
	if len(errs) > 0 {
		t.Fatal(errs)
	}
	if valid.counts["skuCount"] != 5 || valid.counts["outboundDailyRows"] != 228 {
		t.Fatal(valid.counts)
	}
	var doc object
	if err := json.Unmarshal(fixture, &doc); err != nil {
		t.Fatal(err)
	}
	compact, _ := json.Marshal(doc)
	snap, e := validate(compact)
	if len(e) != 0 {
		t.Fatal(e)
	}
	pretty, _ := json.MarshalIndent(doc, "", "  ")
	formatted, _ := validate(pretty)
	if snap.hash != formatted.hash {
		t.Fatal("canonical hash mismatch")
	}
	for name, mutate := range map[string]func(object){
		"pack":      func(d object) { array(d, "skus")[0].(object)["pack"] = "3" },
		"group":     func(d object) { array(d, "outboundDaily")[0].(object)["group"] = "missing" },
		"cutoff":    func(d object) { d["meta"].(object)["cutoffDate"] = d["date"] },
		"qty":       func(d object) { array(d, "inboundOrders")[0].(object)["qty"] = -1 },
		"sku":       func(d object) { d["skus"] = append(array(d, "skus"), array(d, "skus")[0]) },
		"date":      func(d object) { array(d, "outboundDaily")[0].(object)["date"] = "2025-02-30" },
		"duplicate": func(d object) { d["outboundDaily"] = append(array(d, "outboundDaily"), array(d, "outboundDaily")[0]) },
		"target": func(d object) {
			p := d["config"].(object)["transferPolicy"].(object)
			array(p, "targets")[0].(object)["group"] = array(p, "stoppedGroups")[0]
		},
	} {
		t.Run(name, func(t *testing.T) {
			var d object
			json.Unmarshal(fixture, &d)
			mutate(d)
			raw, _ := json.Marshal(d)
			_, err := validate(raw)
			if len(err) == 0 || err[0].Path == "" {
				t.Fatal(err)
			}
		})
	}
	older := array(doc, "stock")[0].(object)
	newer := object{}
	for k, v := range older {
		newer[k] = v
	}
	newer["operateTime"] = "2026-12-17T01:00:00Z"
	newer["available"] = 999
	doc["stock"] = append(array(doc, "stock"), newer)
	raw, _ := json.Marshal(doc)
	result, e := validate(raw)
	if len(e) != 0 || result.counts["stockRows"] != 13 || !bytes.Contains(result.data, []byte(`"available":999`)) {
		t.Fatal(e)
	}
}

func TestBrowser(t *testing.T) {
	s := server{admins: []string{"test"}}
	routes := s.routes()
	for path, status := range map[string]int{"/": 200, "/api/v1/openapi.json": 200, "/api/v1/files": 401, "/assets/data.js": 404, "/api/import": 404, "/examples/snapshot.example.json": 404} {
		r := httptest.NewRequest("GET", path, nil)
		r.Header.Set("X-Pangu-Role", "admin")
		r.Header.Set("X-Restock-User", "test")
		w := httptest.NewRecorder()
		routes.ServeHTTP(w, r)
		if w.Code != status {
			t.Errorf("%s %d", path, w.Code)
		}
	}
	w := httptest.NewRecorder()
	routes.ServeHTTP(w, httptest.NewRequest("GET", "/api/state", nil))
	if w.Code != 403 {
		t.Fatal("anonymous read")
	}
}

func TestBodyLimits(t *testing.T) {
	if validFile("x.js", []byte("%PDF-")) || validFile("x.xlsx", []byte("junk")) || validFile("x.pdf", []byte("not PDF")) {
		t.Fatal("invalid document accepted")
	}
	for _, n := range []int{maxSize, maxSize + 1} {
		var form fileForm
		b := strings.NewReader("--boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"abc.csv\"\r\n\r\n" + strings.Repeat("1", n) + "\r\n--boundary--\r\n")
		req := httptest.NewRequest("POST", "/api/v1/files", b)
		req.Header.Set("Content-Type", "multipart/form-data; boundary=boundary")
		w := httptest.NewRecorder()
		code, _ := form.read(w, req)
		if (n == maxSize && (code != 422 || len(form.data) != maxSize)) || (n > maxSize && code != 413) {
			t.Fatal("file size", n, code)
		}
	}
	w := httptest.NewRecorder()
	r := httptest.NewRequest("POST", "/api/v1/snapshots/validate", strings.NewReader(strings.Repeat(" ", maxSize+1)))
	r.Header.Set("Content-Type", "application/json")
	new(server).importRequest(w, r)
	if w.Code != 413 {
		t.Fatal("snapshot body limit")
	}
}

func TestAccountAccess(t *testing.T) {
	routes := (&server{admins: []string{"owner"}}).routes()
	for _, tc := range []struct {
		user, role, method, path string
		want                     int
	}{
		{"", "read", "GET", "/", 403},
		{"employee", "", "GET", "/", 403},
		{"employee", "admin", "GET", "/", 403},
		{"employee", "read", "GET", "/", 200},
		{"employee", "simulate", "GET", "/", 200},
		{"owner", "admin", "GET", "/", 200},
		{"employee", "read", "GET", "/api/v1/files", 401},
		{"employee", "read", "PUT", "/api/state", 405},
	} {
		r := httptest.NewRequest(tc.method, tc.path, nil)
		r.Header.Set("X-Restock-User", tc.user)
		r.Header.Set("X-Pangu-Role", tc.role)
		w := httptest.NewRecorder()
		routes.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Errorf("%+v got %d", tc, w.Code)
		}
	}
}
