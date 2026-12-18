package main

import (
	"context"
	"encoding/json"
	"os"
	"testing"
)

func TestModelVersion(t *testing.T) {
	db := testDB(t)
	if _, e := db.Exec("INSERT INTO restock_snapshots(date,version,sha256,payload,counts) VALUES('2026-12-16',1,'test',$1,'{}')", fixture); e != nil {
		t.Fatal(e)
	}
	if _, e := db.Exec("UPDATE restock_state SET current_id=1"); e != nil {
		t.Fatal(e)
	}
	var id, version int64
	var data []byte
	if e := db.QueryRow(modelInput, revision).Scan(&id, &version, &data); e != nil {
		t.Fatal(e)
	}
	out := []byte(`{"engine":"Prophet","categories":[]}`)
	if os.Getenv("RESTOCK_TEST_MODEL") != "" {
		var e error
		out, e = runModel(context.Background(), data)
		if e != nil {
			t.Fatal(e)
		}
		var result struct{ Engine string }
		if err := json.Unmarshal(out, &result); err != nil || result.Engine != "Prophet" {
			t.Fatal("invalid result")
		}
	}
	if _, err := db.Exec(modelWrite, id, version, revision, out); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(modelInput, revision).Scan(&id, &version, &data); err == nil {
		t.Fatal("fit repeated")
	}
	if _, e := db.Exec("UPDATE restock_forecast SET version=1"); e != nil {
		t.Fatal(e)
	}
	res, err := db.Exec(modelWrite, id, version, revision, out)
	if err != nil {
		t.Fatal(err)
	}
	if n, _ := res.RowsAffected(); n != 0 {
		t.Fatal("stale result published")
	}
	if err := db.QueryRow(modelInput, revision).Scan(&id, &version, &data); err != nil || version != 1 {
		t.Fatal("missing retrain", err)
	}
}
