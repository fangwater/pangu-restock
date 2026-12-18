package main

import (
	"bytes"
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"log"
	"os"
	"os/exec"
	"time"
)

//go:embed model/demand.py
var modelScript string

const modelSchema = `
CREATE TABLE IF NOT EXISTS restock_model (
 id int PRIMARY KEY CHECK (id=1),
 snapshot_id bigint NOT NULL, rules_version bigint NOT NULL,
 revision text NOT NULL, result jsonb NOT NULL
);`

// Use only snapshots published at a similar clock time. The model also checks
// source timestamps and warehouse-local dates before estimating partial exposure.
const modelInput = `
WITH source AS (
 SELECT d.id,d.created_at,d.payload,f.rules,f.version
 FROM restock_state st JOIN restock_snapshots d ON d.id=st.current_id
 JOIN restock_forecast f ON f.id=1
 WHERE st.id=1 AND NOT EXISTS (SELECT FROM restock_model m
 WHERE m.snapshot_id=d.id AND m.rules_version=f.version AND m.revision=$1)
), samples AS (
 SELECT DISTINCT ON (i) i,p.id FROM source s, generate_series(1,28) i
 JOIN restock_snapshots p ON true
 WHERE p.created_at BETWEEN s.created_at-i*interval '24 hours'-interval '10 minutes'
 AND s.created_at-i*interval '24 hours'+interval '10 minutes'
 ORDER BY i,abs(extract(epoch from (s.created_at-i*interval '24 hours'-p.created_at)))
)
SELECT s.id,s.version,json_build_object(
 'date',payload->'date','at',payload->'meta'->'generatedAt','config',payload->'config',
 'skus',payload->'skus','stock',payload->'stock','outbound',payload->'outboundDaily','rules',rules,
 'samples',(SELECT json_agg(json_build_object('at',p.payload->'meta'->'generatedAt',
 'rows',(SELECT json_agg(r) FROM jsonb_array_elements(p.payload->'outboundDaily') r
 WHERE r->>'date' >= (p.date-1)::text))) FROM samples JOIN restock_snapshots p USING(id)))
FROM source s`

const modelWrite = `INSERT INTO restock_model(id,snapshot_id,rules_version,revision,result)
 SELECT 1,st.current_id,f.version,$3,$4 FROM restock_state st, restock_forecast f
 WHERE st.id=1 AND f.id=1 AND st.current_id=$1 AND f.version=$2
 ON CONFLICT(id) DO UPDATE SET snapshot_id=excluded.snapshot_id,rules_version=excluded.rules_version,
 revision=excluded.revision,result=excluded.result`

func runModel(ctx context.Context, input []byte) ([]byte, error) {
	// CmdStan writes intermediate data. Confine it to private, memory-backed storage.
	dir, err := os.MkdirTemp("/dev/shm", "restock-model-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	cmd := exec.CommandContext(ctx, "/opt/pangu-restock/prophet-1.2.1/bin/python", "-I", "-B", "-c", modelScript)
	cmd.Dir = dir
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + dir, "MPLCONFIGDIR=" + dir, "TMPDIR=" + dir, "OPENBLAS_NUM_THREADS=1", "OMP_NUM_THREADS=1", "LANG=C.UTF-8"}
	cmd.Stdin = bytes.NewReader(input)
	out, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	if len(out) > 2<<20 || !json.Valid(out) {
		return nil, errors.New("invalid model output")
	}
	return out, nil
}

func (s *server) fit(ctx context.Context) error {
	var id, version int64
	var data []byte
	err := s.db.QueryRowContext(ctx, modelInput, revision).Scan(&id, &version, &data)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	out, err := runModel(ctx, data)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, modelWrite, id, version, revision, out)
	return err
}

func (s *server) modelLoop(ctx context.Context) {
	for ctx.Err() == nil {
		job, cancel := context.WithTimeout(ctx, 2*time.Minute)
		err := s.fit(job)
		cancel()
		delay := 15 * time.Second
		if err != nil {
			log.Printf("Prophet fit unavailable: %T", err)
			delay = time.Minute
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
	}
}
