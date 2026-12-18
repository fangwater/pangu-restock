package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

// Rules live outside the signed snapshot and survive replacement by either publisher.
const forecastSchema = `
CREATE TABLE IF NOT EXISTS restock_forecast (
 id int PRIMARY KEY CHECK (id=1),
 version bigint NOT NULL DEFAULT 0,
 rules jsonb NOT NULL DEFAULT '{"starts":[],"periods":[]}',
 updated_by text, updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO restock_forecast(id) VALUES(1) ON CONFLICT DO NOTHING;`

type shareStart struct {
	CategoryID string `json:"categoryId"`
	Start      string `json:"start"`
}

type adjustment struct {
	CategoryID string  `json:"categoryId"`
	Name       string  `json:"name"`
	Start      string  `json:"start"`
	End        string  `json:"end"`
	Factor     float64 `json:"factor"`
}

type forecastRules struct {
	Starts  []shareStart `json:"starts"`
	Periods []adjustment `json:"periods"`
}

func (f forecastRules) check(cats map[string]bool) string {
	if f.Starts == nil || f.Periods == nil || len(f.Periods) > 500 {
		return "缺少分仓起始日或调整时段列表，调整时段最多 500 条"
	}
	dateOK := func(d string) bool { return validDate(d) && d >= "1000-01-01" }
	seen := map[string]bool{}
	for _, v := range f.Starts {
		if !cats[v.CategoryID] || seen[v.CategoryID] || !dateOK(v.Start) {
			return "分仓起始日无效、类目不存在或重复"
		}
		seen[v.CategoryID] = true
	}
	for i, v := range f.Periods {
		if v.CategoryID != "" && !cats[v.CategoryID] {
			return "调整类目不存在"
		}
		if strings.TrimSpace(v.Name) == "" || len([]rune(v.Name)) > 60 || strings.ContainsRune(v.Name, 0) {
			return "调整名称应为 1–60 个字符"
		}
		if !dateOK(v.Start) || !dateOK(v.End) || v.Start > v.End {
			return "调整日期区间无效"
		}
		if v.Factor < 0.01 || v.Factor > 10 {
			return "系数应为 0.01–10"
		}
		for _, prev := range f.Periods[:i] {
			if v.CategoryID == prev.CategoryID && v.Start <= prev.End && prev.Start <= v.End {
				return "同一范围的调整时段不能重叠"
			}
		}
	}
	return ""
}

func (s *server) saveForecast(w http.ResponseWriter, r *http.Request, admin bool) {
	if !admin || !sameOriginRequest(r) {
		problem(w, 403, "无预测设置权限或来源无效")
		return
	}
	if r.Method != "POST" {
		problem(w, 405, "仅支持 POST")
		return
	}
	var input struct {
		Version *int64 `json:"version"`
		forecastRules
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10))
	dec.DisallowUnknownFields()
	if dec.Decode(&input) != nil || dec.Decode(new(any)) != io.EOF || input.Version == nil {
		problem(w, 400, "预测设置格式错误")
		return
	}
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		failure(w, err)
		return
	}
	defer tx.Rollback()
	var raw []byte
	err = tx.QueryRowContext(ctx, `SELECT d.payload->'config'->'categories'
	FROM restock_state st JOIN restock_snapshots d ON d.id=st.current_id WHERE st.id=1 FOR SHARE OF st`).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		problem(w, 409, "暂无数据截面")
		return
	}
	if err != nil {
		failure(w, err)
		return
	}
	var categories []struct{ ID string }
	if err = json.Unmarshal(raw, &categories); err != nil {
		failure(w, err)
		return
	}
	cats := map[string]bool{}
	for _, c := range categories {
		cats[c.ID] = true
	}
	if msg := input.check(cats); msg != "" {
		problem(w, 422, msg)
		return
	}
	data, err := json.Marshal(input.forecastRules)
	if err != nil {
		failure(w, err)
		return
	}
	var next int64
	err = tx.QueryRowContext(ctx, `UPDATE restock_forecast SET rules=$1,version=version+1,updated_by=$2,updated_at=now()
	WHERE id=1 AND version=$3 RETURNING version`, data, r.Header.Get("X-Restock-User"), *input.Version).Scan(&next)
	if errors.Is(err, sql.ErrNoRows) {
		problem(w, 409, "预测设置已变更，请刷新页面")
		return
	}
	if err != nil {
		failure(w, err)
		return
	}
	if err = tx.Commit(); err != nil {
		failure(w, err)
		return
	}
	output(w, object{"version": next})
}
