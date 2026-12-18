package main

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"testing"
)

func TestForecastSettings(t *testing.T) {
	db := testDB(t)
	if _, err := db.Exec("INSERT INTO restock_snapshots(date,version,sha256,payload,counts) VALUES('2026-12-16',1,'test',$1,'{}')", fixture); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("UPDATE restock_state SET current_id=1"); err != nil {
		t.Fatal(err)
	}
	app := (&server{db: db, admins: []string{"operator"}}).routes()
	do := func(role, origin string, body []byte, want int) []byte {
		method, path := "POST", "forecast"
		if body == nil {
			method, path = "GET", "state"
		}
		r := httptest.NewRequest(method, "https://example.org/api/"+path, bytes.NewReader(body))
		r.Header.Set("Origin", origin)
		r.Header.Set("X-Restock-User", "operator")
		r.Header.Set("X-Pangu-Role", role)
		r.Header.Set("X-Restock-Request", "1")
		w := httptest.NewRecorder()
		app.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("expected %d got %d %.100s", want, w.Code, w.Body.String())
		}
		if body == nil && (w.Header().Get("X-Restock-Forecast") == "1") != (role == "admin") {
			t.Fatal("bad permission header")
		}
		return w.Body.Bytes()
	}
	good := []byte(`{"version":0,"starts":[{"categoryId":"cat-a","start":"2026-12-01"}],"periods":[{"categoryId":"cat-a","name":"test","start":"2026-12-20","end":"2026-12-25","factor":0.9}]}`)
	const origin = "https://example.org"
	do("read", origin, good, 403)
	do("simulate", origin, good, 403)
	do("admin", "https://other.example", good, 403)
	do("admin", origin, []byte("{}"), 400)
	for from, to := range map[string]string{"cat-a": "missing", "0.9": "0", "2026-12-25": "2026-12-10", "2026-12-01": "2026-02-30"} {
		do("admin", origin, bytes.ReplaceAll(good, []byte(from), []byte(to)), 422)
	}
	do("admin", origin, good, 200)
	do("admin", origin, good, 409)
	if _, err := db.Exec("INSERT INTO restock_snapshots(date,version,sha256,payload,counts) VALUES('2026-12-16',2,'test2',$1,'{}')", fixture); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("UPDATE restock_state SET current_id=2"); err != nil {
		t.Fatal(err)
	}
	for _, role := range []string{"admin", "read", "simulate"} {
		var out struct {
			Forecast struct {
				Version int
				forecastRules
			}
			Dataset object
		}
		if err := json.Unmarshal(do(role, origin, nil, 200), &out); err != nil {
			t.Fatal(err)
		}
		if out.Forecast.Version != 1 || len(out.Forecast.Starts) != 1 || out.Forecast.Periods[0].Factor != 0.9 || out.Dataset["forecast"] != nil {
			t.Fatal("rules not isolated")
		}
	}
}

func TestOverlap(t *testing.T) {
	a := adjustment{Start: "2026-01-01", End: "2026-01-02", Name: "test", Factor: 1.1}
	b := a
	b.Start = a.End
	f := forecastRules{Starts: []shareStart{}, Periods: []adjustment{a, b}}
	if f.check(nil) == "" {
		t.Fatal("overlap accepted")
	}
	f.Periods[1].CategoryID = "demo"
	if f.check(map[string]bool{"demo": true}) != "" {
		t.Fatal("category override rejected")
	}
}
