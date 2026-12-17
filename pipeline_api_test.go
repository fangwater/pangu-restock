package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"testing"
	"time"
)

func TestRefreshWorkflow(t *testing.T) {
	db := testDB(t)
	if _, err := db.Exec(jobSchema); err != nil {
		t.Fatal(err)
	}
	pub, priv, _ := ed25519.GenerateKey(nil)
	worker, secret, _ := ed25519.GenerateKey(nil)
	t.Setenv("RESTOCK_PIPELINE_PUBLIC_KEY", base64.StdEncoding.EncodeToString(worker))
	app := (&server{db, []string{"owner"}, t.TempDir(), pub}).routes()
	now := time.Now().Unix()
	enc := base64.RawURLEncoding.EncodeToString
	b := enc([]byte(`{"alg":"EdDSA","typ":"JWT"}`)) + "." + enc([]byte(fmt.Sprintf(`{"iss":"hk-restock","aud":"pangu-restock:snapshots","iat":%d,"exp":%d}`, now, now+90)))
	hk := "Bearer " + b + "." + enc(ed25519.Sign(secret, []byte(b)))
	wb := token(priv, now)
	do := func(method, path, auth string, body []byte, want int) string {
		req := httptest.NewRequest(method, "https://example.org/api/"+path, bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Restock-User", "owner")
		req.Header.Set("X-Pangu-Role", auth)
		req.Header.Set("X-Refresh-Id", "1")
		req.Header.Set("X-Base-Id", "1")
		req.Header.Set("X-Restock-Request", "1")
		req.Header.Set("Origin", "https://example.org")
		req.Header.Set("Authorization", auth)
		w := httptest.NewRecorder()
		app.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s %s got %d expected %d: %.120s", method, path, w.Code, want, w.Body.String())
		}
		return w.Body.String()
	}
	var snap map[string]any
	json.Unmarshal(fixture, &snap)
	path := "v1/snapshots/" + snap["date"].(string)
	do("PUT", path, wb, fixture, 201)
	do("POST", "refresh", "read", nil, 403)
	do("POST", "refresh", "simulate", nil, 403)
	do("POST", "refresh", "admin", nil, 200)
	do("POST", "refresh", "admin", nil, 200)
	do("GET", "v1/pipeline/base", wb, nil, 404)
	do("POST", "v1/pipeline/claim", hk, nil, 200)
	do("POST", "v1/pipeline/claim", hk, nil, 204)
	do("GET", "v1/pipeline/base", hk, nil, 200)
	do("POST", "v1/snapshots/validate", hk, fixture, 200)
	do("PUT", path, hk, fixture, 200)
	do("PUT", path, hk, fixture, 412)
	if !bytes.Contains([]byte(do("GET", "refresh", "admin", nil, 200)), []byte(`"done"`)) {
		t.Fatal("job not completed")
	}
	// A manual completion in this hour satisfies the scheduled run.
	do("POST", "v1/pipeline/claim", hk, nil, 204)
	age := func(expr string) {
		t.Helper()
		if _, err := db.Exec("UPDATE restock_refresh SET updated=" + expr); err != nil {
			t.Fatal(err)
		}
	}
	age("date_trunc('hour',now(),'Asia/Shanghai')-interval '1 second'")
	do("POST", "v1/pipeline/claim", hk, nil, 200)
	do("POST", "v1/pipeline/claim", hk, nil, 204)
	age("now()-interval '21 minutes'")
	do("POST", "v1/pipeline/claim", hk, nil, 200)
	if _, err := db.Exec("UPDATE restock_refresh SET state='failed',updated=now()"); err != nil {
		t.Fatal(err)
	}
	do("POST", "v1/pipeline/claim", hk, nil, 204)
	do("POST", "refresh", "admin", nil, 200)
	do("POST", "v1/pipeline/claim", hk, nil, 200)
	do("POST", "v1/pipeline/claim", hk, nil, 204)
	if _, err := db.Exec("UPDATE restock_refresh SET state='failed',updated=now()-interval '1 day'"); err != nil {
		t.Fatal(err)
	}
	do("POST", "v1/pipeline/claim", hk, nil, 200)
	do("POST", "v1/pipeline/claim", hk, nil, 204)
}
