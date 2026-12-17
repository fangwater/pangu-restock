//go:build xlwms

package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

type fake struct{ missing bool }

func (f fake) Request(ctx context.Context, p string, a any) (row, error) {
	if strings.HasSuffix(p, "pageList") {
		return row{"data": row{"total": float64(1), "records": []any{row{"outboundOrderNo": "private", "status": 3}}}}, nil
	}
	if f.missing {
		return row{"data": []any{}}, nil
	}
	return row{"data": []any{row{"outboundOrderNo": "private", "status": 3, "whCode": "wh", "outboundTime": "2026-02-03 09:00:00", "productList": []any{row{"sku": "item", "quantity": 3, "address": "private"}}}}}, nil
}
func TestProjection(t *testing.T) {
	req := request{Day: "2026-02-03", Kind: "outbound"}
	out := project(context.Background(), fake{}, req, "scope", false)
	b, _ := json.Marshal(out)
	if strings.Contains(string(b), "private") || !strings.Contains(string(b), `"qty":3`) {
		t.Fatal("invalid projection")
	}
	defer func() {
		if recover() != "detail" {
			t.Fatal("missing details accepted")
		}
	}()
	project(context.Background(), fake{true}, req, "scope", false)
}
