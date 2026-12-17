//go:build xlwms

// Built against the warehouse manager SDK, on its existing host only.
// No credential, customer, label or outbound address fields leave this process.
package main

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"xlwms-api-manager/internal/config"
	"xlwms-api-manager/internal/credentials"
	"xlwms-api-manager/internal/store"
	"xlwms-api-manager/internal/xlwms"
)

type row = map[string]any
type reader struct {
	db      *store.Postgres
	allowed map[string]bool
	public  ed25519.PublicKey
	busy    chan struct{}
	cache   map[string]cacheEntry
}
type cacheEntry struct {
	until   time.Time
	payload []byte
}
type request struct {
	Kind      string
	Day       string
	Timestamp int64
	Nonce     string
}

func pick(r row, fields string) row {
	ret := row{}
	for _, k := range strings.Fields(fields) {
		ret[k] = r[k]
	}
	return ret
}

type api interface {
	Request(context.Context, string, any) (row, error)
}

func call(ctx context.Context, c api, path string, args row) any {
	for i := 0; i < 4; i++ {
		if ctx.Err() != nil {
			break
		}
		if i > 0 {
			time.Sleep(time.Duration(i) * time.Second)
		}
		result, err := c.Request(ctx, path, args)
		if err == nil {
			return result["data"]
		}
		var e *xlwms.APIError
		if errors.As(err, &e) && e.Status < 500 && e.Status != 429 && e.Code != "429" && e.Code != "500" && e.Code != "502" && e.Code != "503" {
			break
		}
	}
	panic("upstream")
}
func pages(ctx context.Context, c api, path string, args row, key string) []row {
	seen := map[string]bool{}
	all := []row{}
	total := -1
	for page := 1; page <= 400; page++ {
		args["page"] = page
		args["pageSize"] = 50
		data := call(ctx, c, path, args).(row)
		n := int(data["total"].(float64))
		if total < 0 {
			total = n
		}
		if total != n {
			panic("changed")
		}
		rows, _ := data["records"].([]any)
		for _, v := range rows {
			r := v.(row)
			if key != "" {
				id := r[key].(string)
				if id == "" || seen[id] {
					panic("duplicate")
				}
				seen[id] = true
			}
			all = append(all, r)
		}
		if len(all) == total {
			return all
		}
		if len(rows) == 0 || len(all) > total {
			break
		}
	}
	panic("page")
}
func details(ctx context.Context, c api, path, key string, ids []string) []row {
	// Bound concurrency on the existing warehouse account.
	var result []row
	for len(ids) > 0 {
		n := min(150, len(ids))
		batch := make([][]row, (n+49)/50)
		var wg sync.WaitGroup
		for i := range batch {
			wg.Add(1)
			go func() {
				defer wg.Done()
				defer func() { _ = recover() }()
				batch[i] = fetchBatch(ctx, c, path, key, ids[i*50:min(i*50+50, n)])
			}()
		}
		wg.Wait()
		for _, rows := range batch {
			if len(rows) == 0 {
				panic("detail")
			}
			result = append(result, rows...)
		}
		ids = ids[n:]
	}
	return result
}
func fetchBatch(ctx context.Context, c api, path, key string, ids []string) []row {
	all := []row{}
	for len(ids) > 0 {
		n := min(len(ids), 50)
		missing := map[string]bool{}
		for _, id := range ids[:n] {
			missing[id] = true
		}
		batch := call(ctx, c, path, row{key + "List": ids[:n]}).([]any)
		for _, v := range batch {
			r := v.(row)
			id := r[key].(string)
			if !missing[id] {
				panic("detail")
			}
			delete(missing, id)
			all = append(all, r)
		}
		if len(missing) > 0 {
			panic("detail")
		}
		ids = ids[n:]
	}
	return all
}
func project(ctx context.Context, c api, req request, scope string, hasInbound bool) row {
	out := row{"scope": scope}
	if req.Kind == "stock" {
		stock := []row{}
		for _, r := range pages(ctx, c, xlwms.IntegratedInventoryPath, row{}, "") {
			dto := pick(r, "whCode sku operateTime")
			ps, _ := r["productStockDtl"].(row)
			if ps == nil {
				continue
			}
			dto["values"] = pick(ps, "availableAmount lockAmount transportAmount")
			stock = append(stock, dto)
		}
		out["stock"] = stock
		if hasInbound {
			ids := []string{}
			for _, r := range pages(ctx, c, "/v1/inboundOrder/pageList", row{}, "inboundOrderNo") {
				ids = append(ids, r["inboundOrderNo"].(string))
			}
			orders := []row{}
			for _, r := range details(ctx, c, "/v1/inboundOrder/detail", "inboundOrderNo", ids) {
				dto := pick(r, "inboundOrderNo whCode status expectedDate receivedEndTime shelfEndTime orderCreateTime remark referOrderNo trackingNo")
				lines := []row{}
				for _, l := range r["inboundSkuVOList"].([]any) {
					lines = append(lines, pick(l.(row), "sku quantity receivedQuantity"))
				}
				dto["lines"] = lines
				orders = append(orders, dto)
			}
			out["inbound"] = orders
		}
		return out
	}
	start := req.Day + " 00:00:00"
	end := req.Day + " 23:59:59"
	until := time.Now().In(time.FixedZone("CST", 8*3600)).Add(-10 * time.Second).Format(time.DateTime)
	if end > until {
		end = until
	}
	ids := []string{}
	for _, r := range pages(ctx, c, xlwms.ParcelPagePath, row{"timeType": "outboundTime", "startTime": start, "endTime": end}, "outboundOrderNo") {
		if fmt.Sprint(r["status"]) == "3" {
			ids = append(ids, r["outboundOrderNo"].(string))
		}
	}
	result := []row{}
	for _, r := range details(ctx, c, xlwms.ParcelDetailPath, "outboundOrderNo", ids) {
		if fmt.Sprint(r["status"]) != "3" {
			panic("changed")
		}
		ts := r["outboundTime"].(string)
		if ts < start || ts > end {
			panic("time")
		}
		dto := pick(r, "whCode outboundTime salesPlatform")
		dto["id"] = fmt.Sprintf("%x", sha256.Sum256([]byte(r["outboundOrderNo"].(string))))
		lines := []row{}
		items, _ := r["productList"].([]any)
		if len(items) == 0 {
			items = r["products"].([]any)
		}
		for _, x := range items {
			line := x.(row)
			q := line["qty"]
			if q == nil {
				q = line["quantity"]
			}
			lines = append(lines, row{"sku": line["sku"], "qty": q})
		}
		if len(lines) == 0 {
			panic("detail")
		}
		dto["lines"] = lines
		result = append(result, dto)
	}
	out["out"] = result
	return out
}

func (s *reader) collect(ctx context.Context, req request) (out []row, err error) {
	defer func() {
		if e := recover(); e != nil {
			code := "structure"
			if v, ok := e.(string); ok {
				switch v {
				case "upstream", "changed", "duplicate", "page", "detail", "time":
					code = v
				}
			}
			err = errors.New(code)
		}
	}()
	groups, e := s.db.ListWarehouseAPICredentialGroups(ctx, false)
	if e != nil {
		return nil, errors.New("registry")
	}
	for _, g := range groups {
		id := fmt.Sprintf("%x", sha256.Sum256([]byte(g.Key)))
		inbound, ok := s.allowed[id]
		if !ok {
			continue
		}
		cred, e := s.db.APIScopeCredentials(ctx, g.Key)
		if e != nil || cred.BaseURL != config.DefaultAPIBaseURL {
			return nil, errors.New("scope")
		}
		c := xlwms.NewClient(cred.BaseURL, cred.AppKey, cred.AppSecret, 20*time.Second)
		out = append(out, project(ctx, c, req, id, inbound))
	}
	if len(out) != len(s.allowed) {
		return nil, errors.New("scope")
	}
	sort.Slice(out, func(i, j int) bool { return out[i]["scope"].(string) < out[j]["scope"].(string) })
	return out, nil
}
func (s *reader) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1024))
	sig, e := base64.StdEncoding.DecodeString(r.Header.Get("X-Feed-Signature"))
	var q request
	now := time.Now()
	if r.URL.Path != "/restock-source/v1" || r.Method != "POST" || err != nil || e != nil || !ed25519.Verify(s.public, append([]byte("restock-source-v1\n"), b...), sig) || json.Unmarshal(b, &q) != nil || q.Timestamp < now.Unix()-60 || q.Timestamp > now.Unix()+15 {
		http.Error(w, "unauthorized", 401)
		return
	}
	if q.Kind != "stock" {
		day, e := time.Parse(time.DateOnly, q.Day)
		if q.Kind != "outbound" || e != nil || day.Before(now.AddDate(0, 0, -32)) || day.After(now.Add(8*time.Hour)) {
			http.Error(w, "invalid", 400)
			return
		}
	}
	select {
	case s.busy <- struct{}{}:
		defer func() { <-s.busy }()
	default:
		http.Error(w, "busy", 409)
		return
	}
	// Only cache completed calendar days. Today's orders must be collected anew.
	closed := q.Kind == "outbound" && q.Day < now.In(time.FixedZone("CST", 8*3600)).Format(time.DateOnly)
	if closed && s.cache[q.Day].until.After(now) {
		w.Header().Set("Content-Type", "application/json")
		w.Write(s.cache[q.Day].payload)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Minute)
	defer cancel()
	out, e := s.collect(ctx, q)
	if e != nil {
		log.Print("collection failed: ", e)
		http.Error(w, e.Error(), 503)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	payload, e := json.Marshal(out)
	if e != nil {
		http.Error(w, "encode", 500)
		return
	}
	if closed {
		if s.cache == nil {
			s.cache = map[string]cacheEntry{}
		}
		for k, entry := range s.cache {
			if entry.until.Before(now) {
				delete(s.cache, k)
			}
		}
		s.cache[q.Day] = cacheEntry{now.Add(4 * time.Hour), payload}
	}
	w.Write(payload)
}
func main() {
	cfg, err := config.Load()
	if err != nil {
		log.Fatal("config")
	}
	if _, e := os.Stat(cfg.CredentialKeyFile); e != nil {
		log.Fatal("key unavailable")
	}
	cipher, err := credentials.EnsureKeyFile(cfg.CredentialKeyFile)
	if err != nil {
		log.Fatal("key unavailable")
	}
	db, err := store.NewPostgres(context.Background(), cfg.DatabaseURL, cipher)
	if err != nil {
		log.Fatal("registry unavailable")
	}
	defer db.Close()
	s := reader{db: db, allowed: map[string]bool{}, busy: make(chan struct{}, 1)}
	if len(os.Args) > 1 && os.Args[1] == "-scopes" {
		groups, e := db.ListWarehouseAPICredentialGroups(context.Background(), false)
		if e != nil {
			log.Fatal("registry")
		}
		for _, g := range groups {
			fmt.Printf("%x %d %d\n", sha256.Sum256([]byte(g.Key)), g.SKUCount, len(g.WarehouseCodes))
		}
		return
	}
	for _, setting := range strings.Fields(os.Getenv("RESTOCK_SCOPES")) {
		id, flag, _ := strings.Cut(setting, ":")
		inbound, e := strconv.ParseBool(flag)
		if e != nil || len(id) != 64 {
			log.Fatal("invalid scope")
		}
		s.allowed[id] = inbound
	}
	s.public, err = base64.StdEncoding.DecodeString(os.Getenv("RESTOCK_FEED_PUBLIC_KEY"))
	if err != nil || len(s.public) != 32 || len(s.allowed) == 0 {
		log.Fatal("missing configuration")
	}
	srv := http.Server{Addr: "127.0.0.1:18138", ReadTimeout: 10 * time.Second, WriteTimeout: 250 * time.Second, Handler: &s}
	log.Fatal(srv.ListenAndServe())
}
