package main

import (
	"bytes"
	"crypto/ed25519"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strconv"
	"time"
)

const jobSchema = `
CREATE TABLE IF NOT EXISTS restock_refresh (
 id int primary key check(id=1),
 seq bigint not null default 0,
 state text not null default 'idle',
 reason text not null default '',
 updated timestamptz not null default now(),
 base_id bigint,
 last_daily date
);
INSERT INTO restock_refresh(id) VALUES(1) ON CONFLICT DO NOTHING;`

func workerKey() ed25519.PublicKey {
	k, err := base64.StdEncoding.DecodeString(os.Getenv("RESTOCK_PIPELINE_PUBLIC_KEY"))
	if err != nil || len(k) != ed25519.PublicKeySize {
		return nil
	}
	return k
}

func (s *server) refresh(w http.ResponseWriter, r *http.Request, admin bool) {
	if !admin || len(workerKey()) == 0 {
		problem(w, 403, "无更新权限")
		return
	}
	if r.Method == "POST" {
		if r.Header.Get("Origin") != "https://"+r.Host || r.Header.Get("X-Restock-Request") != "1" || r.Header.Get("Sec-Fetch-Site") == "cross-site" {
			problem(w, 403, "请求来源无效")
			return
		}
		_, err := s.db.ExecContext(r.Context(), `UPDATE restock_refresh SET seq=seq+1,state='queued',updated=now(),reason='' WHERE id=1 AND (state NOT IN ('queued','running') OR updated<now()-interval '20 minutes')`)
		if err != nil {
			failure(w, err)
			return
		}
	} else if r.Method != "GET" {
		problem(w, 405, "不支持的操作")
		return
	}
	var seq int64
	var state, reason string
	err := s.db.QueryRowContext(r.Context(), `SELECT seq,state,reason FROM restock_refresh WHERE id=1`).Scan(&seq, &state, &reason)
	if err != nil {
		failure(w, err)
		return
	}
	output(w, object{"id": seq, "state": state, "error": reason})
}

// One outstanding job. Only the signed HK publisher can acquire or close it.
// A worker lost mid-request may be replaced after the lease expires.
func (s *server) claim(w http.ResponseWriter, r *http.Request) {
	var seq, base int64
	// Schedule once after 17:00 Shanghai time (all US warehouse days have closed).
	err := s.db.QueryRowContext(r.Context(), `
 WITH clock AS (SELECT now() AT TIME ZONE 'Asia/Shanghai' AS localtime_cn)
 UPDATE restock_refresh j SET seq=seq+CASE WHEN state='queued' THEN 0 ELSE 1 END,
 state='running',updated=now(),base_id=st.current_id,reason='',
 last_daily=CASE WHEN localtime_cn::time>='17:00' THEN localtime_cn::date ELSE last_daily END
 FROM restock_state st,clock WHERE j.id=1 AND st.id=1 AND st.current_id IS NOT NULL AND
 (state='queued' OR (state='running' AND updated<now()-interval '20 minutes') OR
 (state<>'running' AND localtime_cn::time>='17:00' AND last_daily IS DISTINCT FROM localtime_cn::date))
 RETURNING seq,base_id`).Scan(&seq, &base)
	if errors.Is(err, sql.ErrNoRows) {
		w.WriteHeader(204)
		return
	}
	if err != nil {
		failure(w, err)
		return
	}
	output(w, object{"id": seq, "base": base})
}

func (s *server) failJob(w http.ResponseWriter, r *http.Request) {
	reasons := map[string]string{"stock": "库存或入库单核对失败", "outbound": "出库明细不完整或历史核对失败", "source": "数据源暂不可用", "validation": "截面校验失败", "conflict": "截面版本已变化", "publish": "提交失败", "master": "SKU 或仓库配置不匹配"}
	reason := reasons[r.URL.Query().Get("code")]
	seq, e := strconv.ParseInt(r.Header.Get("X-Refresh-Id"), 10, 64)
	if reason == "" || e != nil {
		problem(w, 400, "参数无效")
		return
	}
	res, err := s.db.ExecContext(r.Context(), `UPDATE restock_refresh SET state='failed',reason=$2,updated=now() WHERE seq=$1 AND state='running'`, seq, reason)
	if err != nil {
		failure(w, err)
		return
	}
	if n, _ := res.RowsAffected(); n != 1 {
		problem(w, 409, "任务已结束")
		return
	}
	w.WriteHeader(204)
}

// Only expose the vessel fields used by the approved restock snapshot.
func (s *server) vessels(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	req, _ := http.NewRequestWithContext(ctx, "GET", "http://127.0.0.1:18131/api/state", nil)
	req.Header.Set("X-Shipping-User", "restock-pipeline")
	req.Header.Set("X-Pangu-Role", "read")
	client := http.Client{Timeout: 12 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		problem(w, 503, "航运数据不可用")
		return
	}
	defer res.Body.Close()
	var data struct {
		Dataset struct{ Shipments, Pending []object }
	}
	if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 64<<20)).Decode(&data) != nil || len(data.Dataset.Shipments) == 0 {
		problem(w, 503, "航运数据不可用")
		return
	}
	rows := []object{}
	for i, list := range [][]object{data.Dataset.Shipments, data.Dataset.Pending} {
		for _, v := range list {
			if str(v, "container") == "" {
				continue
			}
			x := object{"pending": i == 1}
			for _, k := range []string{"container", "bl", "podShort", "pod", "etd", "eta", "vessel", "voyage", "carrier", "supp", "status", "dataNature", "basis"} {
				x[k] = v[k]
			}
			rows = append(rows, x)
		}
	}
	output(w, rows)
}

// Check the purchase evidence against the shipping container index only.
// The legacy asset is decoded strictly as JSON. Never run purchase scripts.
func (s *server) purchaseIndex(w http.ResponseWriter, r *http.Request) {
	req, _ := http.NewRequestWithContext(r.Context(), "GET", "http://127.0.0.1:18130/data/pdc-data.js", nil)
	req.Header.Set("X-Purchase-User", "restock-pipeline")
	req.Header.Set("X-Pangu-Role", "read")
	client := http.Client{Timeout: 12 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		problem(w, 503, "采购数据不可用")
		return
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, 64<<20))
	i := bytes.IndexByte(b, '{')
	var p struct{ Shipments []struct{ Container string } }
	if err != nil || res.StatusCode != 200 || i < 0 || json.NewDecoder(bytes.NewReader(b[i:])).Decode(&p) != nil || len(p.Shipments) == 0 {
		problem(w, 503, "采购数据不可用")
		return
	}
	codes := []string{}
	for _, v := range p.Shipments {
		if v.Container != "" {
			codes = append(codes, v.Container)
		}
	}
	output(w, codes)
}
