package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

type fileInfo struct {
	ID         int64     `json:"id"`
	SnapshotID int64     `json:"snapshotId"`
	RefType    string    `json:"refType"`
	RefID      string    `json:"refId"`
	CreatedAt  time.Time `json:"createdAt"`
	Name       string    `json:"name"`
	Label      string    `json:"label"`
	Size       int       `json:"size"`
	SHA256     string    `json:"sha256"`
	Status     string    `json:"status"`
}

type fileForm struct {
	refType, refID, name, label string
	snapshotID                  int64
	data                        []byte
}

func (f *fileForm) read(w http.ResponseWriter, r *http.Request) (int, string) {
	const limit = maxSize
	typ, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || typ != "multipart/form-data" {
		return 415, "仅支持 multipart/form-data"
	}
	r.Body = http.MaxBytesReader(w, r.Body, limit+(1<<20))
	parts, err := r.MultipartReader()
	if err != nil {
		return 400, "缺少表单边界"
	}
	seen := map[string]bool{}
	for {
		part, err := parts.NextRawPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			return 400, "附件表单无效"
		}
		key := part.FormName()
		_, params, err := mime.ParseMediaType(part.Header.Get("Content-Disposition"))
		if err != nil || seen[key] || part.Header.Get("Content-Transfer-Encoding") != "" {
			return 400, "附件表单字段无效或重复"
		}
		seen[key] = true
		if key == "file" {
			f.name = params["filename"]
			if f.name == "" || f.name != part.FileName() {
				return 422, "附件文件名无效"
			}
			f.data, err = io.ReadAll(io.LimitReader(part, limit+1))
			if len(f.data) > limit {
				return 413, "附件超过 50 MiB"
			}
			if err != nil {
				return 400, "附件内容不完整"
			}
			continue
		}
		value, err := io.ReadAll(io.LimitReader(part, 513))
		if err != nil || len(value) > 512 || part.FileName() != "" || !utf8.Valid(value) || strings.ContainsRune(string(value), 0) {
			return 400, "附件表单字段无效"
		}
		switch key {
		case "refType":
			f.refType = string(value)
		case "refId":
			f.refID = string(value)
		case "label":
			f.label = string(value)
		case "snapshotId":
			f.snapshotID, err = strconv.ParseInt(string(value), 10, 64)
			if err != nil {
				return 422, "截面 ID 无效"
			}
		default:
			return 400, "未知表单字段"
		}
	}
	if strings.TrimSpace(f.refID) == "" || f.snapshotID < 1 || len(f.data) == 0 {
		return 422, "必须提供 refType、refId、snapshotId 和 file"
	}
	return 0, ""
}

func validFile(name string, data []byte) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".jpg", ".jpeg":
		return bytes.HasPrefix(data, []byte{255, 216, 255})
	case ".png":
		return bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n"))
	case ".pdf":
		return bytes.HasPrefix(data, []byte("%PDF-"))
	case ".xls":
		return bytes.HasPrefix(data, []byte{0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1})
	case ".xlsx":
		z, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
		if err != nil {
			return false
		}
		var types, book bool
		for _, entry := range z.File {
			types = types || entry.Name == "[Content_Types].xml"
			book = book || entry.Name == "xl/workbook.xml"
		}
		return types && book
	case ".csv":
		return !bytes.ContainsRune(data, 0) && len(bytes.TrimSpace(data)) > 0 && !bytes.HasPrefix(data, []byte("%PDF-")) && !bytes.HasPrefix(data, []byte("PK\x03\x04"))
	}
	return false
}

func validRef(t string) bool {
	return t == "snapshot" || t == "sku" || t == "inbound" || t == "container"
}

const fileColumns = `id,snapshot_id,ref_type,ref_id,name,label,size,sha256,created_at`
const fileSelect = "SELECT " + fileColumns + " FROM restock_files "

func readFile(row scanner) (fileInfo, error) {
	f := fileInfo{Status: "uploaded"}
	err := row.Scan(&f.ID, &f.SnapshotID, &f.RefType, &f.RefID, &f.Name, &f.Label, &f.Size, &f.SHA256, &f.CreatedAt)
	return f, err
}

func (s *server) fileStatus(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id < 1 {
		invalid(w, fieldError{"id", "附件 ID 无效"})
		return
	}
	f, err := readFile(s.db.QueryRowContext(r.Context(), fileSelect+"WHERE id=$1", id))
	if errors.Is(err, sql.ErrNoRows) {
		problem(w, 404, "附件不存在")
		return
	}
	if err != nil {
		failure(w, err)
		return
	}
	output(w, f)
}
func (s *server) fileList(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if !validRef(q.Get("refType")) || strings.TrimSpace(q.Get("refId")) == "" || strings.ContainsRune(q.Get("refId"), 0) || !utf8.ValidString(q.Get("refId")) {
		invalid(w, fieldError{"refType/refId", "必须指定有效的业务对象"})
		return
	}
	rows, err := s.db.QueryContext(r.Context(), fileSelect+"WHERE ref_type=$1 AND ref_id=$2 ORDER BY id DESC", q.Get("refType"), q.Get("refId"))
	if err != nil {
		failure(w, err)
		return
	}
	defer rows.Close()
	files := []fileInfo{}
	for rows.Next() {
		f, err := readFile(rows)
		if err != nil {
			failure(w, err)
			return
		}
		files = append(files, f)
	}
	if err = rows.Err(); err != nil {
		failure(w, err)
		return
	}
	output(w, object{"items": files})
}

// Immutable content is durable before the metadata transaction commits.
func (s *server) store(hash string, b []byte) error {
	f, err := os.CreateTemp(s.dir, ".partial-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(b); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err = os.Rename(f.Name(), filepath.Join(s.dir, hash)); err != nil {
		return err
	}
	dir, err := os.Open(s.dir)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

const existsSQL = `SELECT CASE $2::text
 WHEN 'snapshot' THEN payload->>'date'=$3
 WHEN 'sku' THEN payload->'skus' @> jsonb_build_array(jsonb_build_object('sku',$3::text))
 WHEN 'inbound' THEN payload->'inboundOrders' @> jsonb_build_array(jsonb_build_object('inboundNo',$3::text))
 WHEN 'container' THEN EXISTS (SELECT 1 FROM jsonb_array_elements(
 coalesce(payload->'vessels','[]') || coalesce(payload->'purchases','[]') || (payload->'inboundOrders')) x WHERE x->>'containerNo'=$3)
 END FROM restock_snapshots WHERE id=$1`

func (s *server) uploadFile(w http.ResponseWriter, r *http.Request) {
	var f fileForm
	if code, msg := f.read(w, r); code != 0 {
		if code == 422 {
			invalid(w, fieldError{"file", msg})
		} else {
			problem(w, code, msg)
		}
		return
	}
	if !validRef(f.refType) {
		invalid(w, fieldError{"refType", "业务对象类型无效"})
		return
	}
	if len(f.label) > 96 {
		invalid(w, fieldError{"label", "标签超过 96 字节"})
		return
	}
	if len(f.name) > 255 || !utf8.ValidString(f.name) || strings.ContainsAny(f.name, "/\\\x00\r\n") || !strings.Contains(f.name, f.refID) || !validFile(f.name, f.data) {
		invalid(w, fieldError{"file", "文件名未含 refId、超过 255 字节或文件格式不符"})
		return
	}
	ctx := r.Context()
	var found bool
	err := s.db.QueryRowContext(ctx, existsSQL, f.snapshotID, f.refType, f.refID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) || err == nil && !found {
		problem(w, 404, "截面或关联对象不存在")
		return
	}
	if err != nil {
		failure(w, err)
		return
	}
	hash := fmt.Sprintf("%x", sha256.Sum256(f.data))
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		failure(w, err)
		return
	}
	defer tx.Rollback()
	result, err := readFile(tx.QueryRowContext(ctx, `INSERT INTO restock_files(snapshot_id,ref_type,ref_id,name,label,size,sha256)
 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(ref_type,ref_id,name) DO NOTHING RETURNING `+fileColumns, f.snapshotID, f.refType, f.refID, f.name, f.label, len(f.data), hash))
	if errors.Is(err, sql.ErrNoRows) {
		prior, e := readFile(tx.QueryRowContext(ctx, fileSelect+"WHERE ref_type=$1 AND ref_id=$2 AND name=$3", f.refType, f.refID, f.name))
		if e != nil {
			failure(w, e)
			return
		}
		if prior.SHA256 != hash || prior.Label != f.label {
			problem(w, 409, "同名附件的内容或标签不同")
			return
		}
		prior.Status = "unchanged"
		output(w, prior)
		return
	}
	if err != nil {
		failure(w, err)
		return
	}
	if err = s.store(hash, f.data); err != nil {
		failure(w, err)
		return
	}
	if err = tx.Commit(); err != nil {
		failure(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Location", fmt.Sprintf("files/%d", result.ID))
	w.WriteHeader(201)
	output(w, result)
}
