package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const schema = modelSchema + forecastSchema + `
CREATE TABLE IF NOT EXISTS restock_snapshots (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 date date NOT NULL, version integer NOT NULL, sha256 text NOT NULL,
 payload jsonb NOT NULL, counts jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),created_by text NOT NULL DEFAULT 'workbuddy',
 UNIQUE(date,version)
);
CREATE TABLE IF NOT EXISTS restock_state (
 id integer PRIMARY KEY CHECK(id=1),
 current_id bigint REFERENCES restock_snapshots(id),
 version integer NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO restock_state(id) VALUES(1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS restock_files (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 snapshot_id bigint NOT NULL REFERENCES restock_snapshots(id),
 ref_type text NOT NULL CHECK(ref_type IN ('snapshot','sku','inbound','container')),
 ref_id text NOT NULL, name text NOT NULL, label text NOT NULL, size bigint NOT NULL,
 sha256 text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 created_by text NOT NULL DEFAULT 'workbuddy', UNIQUE(ref_type,ref_id,name)
);`

func (s *server) state(w http.ResponseWriter, r *http.Request) {
	var raw []byte
	extra := ""
	var args []any
	if r.URL.Path == "/api/state" {
		extra = `, 'forecast', (SELECT rules || jsonb_build_object('version',version) FROM restock_forecast WHERE id=1),
        'model',(SELECT m.result FROM restock_model m JOIN restock_forecast f ON m.rules_version=f.version
        WHERE m.snapshot_id=st.current_id AND m.revision=$1)`
		args = []any{revision}
	}
	err := s.db.QueryRowContext(r.Context(), `SELECT json_build_object('id',coalesce(d.id,0),'version',st.version,
 'date',d.date,'sha256',d.sha256,'dataset',d.payload`+extra+`)
 FROM restock_state st LEFT JOIN restock_snapshots d ON d.id=st.current_id WHERE st.id=1`, args...).Scan(&raw)
	if err != nil {
		failure(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Write(raw)
}

const summarySQL = `SELECT d.id,d.version,d.date::text,d.sha256,d.counts,d.created_at FROM restock_snapshots d `

type scanner interface{ Scan(...any) error }

func readSummary(row scanner) (object, error) {
	var id int64
	var version int
	var date, hash string
	var counts []byte
	var at time.Time
	if err := row.Scan(&id, &version, &date, &hash, &counts, &at); err != nil {
		return nil, err
	}
	result := object{"id": id, "version": version, "date": date, "sha256": hash, "importedAt": at, "status": "imported"}
	if err := json.Unmarshal(counts, &result); err != nil {
		return nil, err
	}
	return result, nil
}
func tag(id any) string { return fmt.Sprintf(`"%d"`, id) }
func (s *server) importStatus(w http.ResponseWriter, r *http.Request) {
	date := r.PathValue("date")
	var row *sql.Row
	if date == "current" {
		row = s.db.QueryRowContext(r.Context(), summarySQL+"JOIN restock_state st ON d.id=st.current_id")
	} else {
		if !validDate(date) || strings.HasPrefix(date, "0000") {
			invalid(w, fieldError{"date", "日期应为 YYYY-MM-DD"})
			return
		}
		row = s.db.QueryRowContext(r.Context(), summarySQL+"WHERE d.date=$1 ORDER BY d.version DESC LIMIT 1", date)
	}
	result, err := readSummary(row)
	if errors.Is(err, sql.ErrNoRows) {
		if date != "current" {
			problem(w, 404, "该日期无截面")
			return
		}
		result = object{"id": 0, "version": 0, "date": nil, "sha256": nil, "status": "empty"}
	} else if err != nil {
		failure(w, err)
		return
	}
	w.Header().Set("ETag", tag(result["id"]))
	output(w, result)
}
func (s *server) history(w http.ResponseWriter, r *http.Request) {
	limit := 30
	if q := r.URL.Query(); q.Has("limit") {
		n, err := strconv.Atoi(q.Get("limit"))
		if err != nil || n < 1 || n > 100 {
			invalid(w, fieldError{"limit", "应为 1 至 100 的整数"})
			return
		}
		limit = n
	}
	rows, err := s.db.QueryContext(r.Context(), summarySQL+"ORDER BY d.date DESC,d.version DESC LIMIT $1", limit)
	if err != nil {
		failure(w, err)
		return
	}
	defer rows.Close()
	items := []object{}
	for rows.Next() {
		v, err := readSummary(rows)
		if err != nil {
			failure(w, err)
			return
		}
		items = append(items, v)
	}
	if err = rows.Err(); err != nil {
		failure(w, err)
		return
	}
	output(w, object{"items": items, "limit": limit})
}

func (s *server) importRequest(w http.ResponseWriter, r *http.Request) {
	typ, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || typ != "application/json" || (params["charset"] != "" && !strings.EqualFold(params["charset"], "utf-8")) {
		problem(w, 415, "仅支持 UTF-8 application/json")
		return
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxSize))
	if err != nil {
		problem(w, 413, "截面读取失败或超过 50 MiB")
		return
	}
	if !utf8.Valid(raw) || !json.Valid(raw) {
		problem(w, 400, "请求体必须是有效的 UTF-8 JSON")
		return
	}
	snap, fields := validate(raw)
	if len(fields) > 0 {
		invalid(w, fields...)
		return
	}
	pathDate := r.PathValue("date")
	dry := r.Method == http.MethodPost
	if dry {
		pathDate = r.URL.Query().Get("date")
	}
	if pathDate != "" && pathDate != snap.date {
		invalid(w, fieldError{"date", "路径或查询日期与截面日期不一致"})
		return
	}
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		failure(w, err)
		return
	}
	defer tx.Rollback()
	var current int64
	var version int
	var last, hash string
	err = tx.QueryRowContext(ctx, `SELECT coalesce(d.id,0),st.version,coalesce(d.date::text,''),coalesce(d.sha256,'')
 FROM restock_state st LEFT JOIN restock_snapshots d ON d.id=st.current_id WHERE st.id=1 FOR UPDATE OF st`).Scan(&current, &version, &last, &hash)
	if err != nil {
		failure(w, err)
		return
	}
	if snap.date < last {
		problem(w, 409, "截面日期早于当前业务日期 "+last)
		return
	}
	if dry {
		receipt := object{"status": "validated", "id": current, "currentId": current, "version": version, "date": snap.date, "sha256": snap.hash}
		for k, v := range snap.counts {
			receipt[k] = v
		}
		output(w, receipt)
		return
	}
	actor := "workbuddy"
	if r.Header.Get("X-Publisher") == "hk-restock" {
		actor = "hk-restock"
		seq, e := strconv.ParseInt(r.Header.Get("X-Refresh-Id"), 10, 64)
		if e != nil || r.Header.Get("X-Base-Id") != strconv.FormatInt(current, 10) {
			problem(w, 412, "任务版本冲突")
			return
		}
		res, e := tx.ExecContext(ctx, `UPDATE restock_refresh SET state='done',reason='',updated=now() WHERE state='running' AND seq=$1 AND base_id=$2 AND updated>=now()-interval '20 minutes'`, seq, current)
		if e != nil {
			failure(w, e)
			return
		}
		if n, _ := res.RowsAffected(); n != 1 {
			problem(w, 412, "任务已失效")
			return
		}
	}
	if snap.hash == hash {
		result, err := readSummary(tx.QueryRowContext(ctx, summarySQL+"WHERE d.id=$1", current))
		if err != nil {
			failure(w, err)
			return
		}
		if err = tx.Commit(); err != nil {
			failure(w, err)
			return
		}
		result["status"] = "unchanged"
		w.Header().Set("ETag", tag(current))
		output(w, result)
		return
	}
	match := r.Header.Get("If-Match")
	created := snap.date != last
	if !created && match == "" {
		problem(w, 428, "同日修订必须提供 If-Match")
		return
	}
	if (created && match != "") || (!created && match != tag(current)) {
		problem(w, 412, "截面版本不匹配")
		return
	}
	if created {
		version = 0
	}
	counts, _ := json.Marshal(snap.counts)
	result, err := readSummary(tx.QueryRowContext(ctx, `INSERT INTO restock_snapshots(date,version,sha256,payload,counts,created_by)
 VALUES($1,$2,$3,$4::jsonb,$5::jsonb,$6) RETURNING id,version,date::text,sha256,counts,created_at`, snap.date, version+1, snap.hash, string(snap.data), string(counts), actor))
	if err != nil {
		failure(w, err)
		return
	}
	if _, err = tx.ExecContext(ctx, `UPDATE restock_state SET current_id=$1,version=$2,updated_at=now() WHERE id=1`, result["id"], version+1); err != nil {
		failure(w, err)
		return
	}
	if err = tx.Commit(); err != nil {
		failure(w, err)
		return
	}
	w.Header().Set("ETag", tag(result["id"]))
	if created {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Location", snap.date)
		w.WriteHeader(201)
	}
	output(w, result)
}
