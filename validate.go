package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	js "github.com/santhosh-tekuri/jsonschema/v6"
)

const maxSize = 50 << 20

type object = map[string]any
type fieldError struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}
type errorsList []fieldError

func (e *errorsList) add(path, msg string) {
	if len(*e) < 50 {
		*e = append(*e, fieldError{path, msg})
	}
}
func invalid(w http.ResponseWriter, fields ...fieldError) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(422)
	output(w, object{"status": 422, "error": "校验失败", "fields": fields})
}

var snapshotSchema = func() *js.Schema {
	b, err := assets.ReadFile("schemas/snapshot.schema.json")
	if err != nil {
		panic(err)
	}
	doc, err := js.UnmarshalJSON(bytes.NewReader(b))
	if err != nil {
		panic(err)
	}
	c := js.NewCompiler()
	c.AssertFormat()
	loc := doc.(object)["$id"].(string)
	if err = c.AddResource(loc, doc); err != nil {
		panic(err)
	}
	return c.MustCompile(loc)
}()

func schemaFields(err *js.ValidationError, out *errorsList) {
	if len(*out) >= 50 {
		return
	}
	if len(err.Causes) > 0 {
		for _, child := range err.Causes {
			schemaFields(child, out)
			if len(*out) >= 50 {
				break
			}
		}
		return
	}
	var path string
	for _, k := range err.InstanceLocation {
		if _, e := strconv.Atoi(k); e == nil {
			path += "[" + k + "]"
		} else {
			if path != "" {
				path += "."
			}
			path += k
		}
	}
	if path == "" {
		path = "$"
	}
	out.add(path, err.BasicOutput().Error.String())
}

type snapshot struct {
	date   string
	data   []byte
	hash   string
	counts map[string]int
}

func array(o object, k string) []any { a, _ := o[k].([]any); return a }
func str(o object, k string) string  { v, _ := o[k].(string); return v }
func rowPath(k string, i int) string { return k + "[" + strconv.Itoa(i) + "]" }

type index map[string]object

func (errs *errorsList) unique(rows []any, path, key string) index {
	set := index{}
	for i, v := range rows {
		item := v.(object)
		value := str(item, key)
		if strings.TrimSpace(value) == "" || set[value] != nil {
			errs.add(rowPath(path, i)+"."+key, "主键为空或重复")
		}
		set[value] = item
	}
	return set
}
func (errs *errorsList) ref(row object, path, key string, idx index) {
	if idx[str(row, key)] == nil {
		errs.add(path+"."+key, "引用不存在")
	}
}
func (errs *errorsList) stock(doc object, skus, warehouses index) {
	type key struct{ subject, wh, sku string }
	pos := map[key]int{}
	latest := make([]any, 0, len(array(doc, "stock")))
	for i, v := range array(doc, "stock") {
		r := v.(object)
		p := rowPath("stock", i)
		errs.ref(r, p, "sku", skus)
		errs.ref(r, p, "warehouseCode", warehouses)
		k := key{str(r, "subject"), str(r, "warehouseCode"), str(r, "sku")}
		j, ok := pos[k]
		if !ok {
			pos[k] = len(latest)
			latest = append(latest, r)
			continue
		}
		t1, e1 := time.Parse(time.RFC3339Nano, str(latest[j].(object), "operateTime"))
		t2, e2 := time.Parse(time.RFC3339Nano, str(r, "operateTime"))
		if e1 != nil || e2 != nil || t1.Equal(t2) {
			errs.add(p+".operateTime", "重复库存需提供可区分先后的带时区时间")
			continue
		}
		if t2.After(t1) {
			latest[j] = r
		}
	}
	doc["stock"] = latest
}

func (errs *errorsList) references(doc object) int {
	cfg := doc["config"].(object)
	groups := errs.unique(array(cfg, "groups"), "config.groups", "key")
	cats := errs.unique(array(cfg, "categories"), "config.categories", "id")
	wh := errs.unique(array(cfg, "warehouses"), "config.warehouses", "code")
	errs.unique(array(cfg, "platforms"), "config.platforms", "code")
	skus := errs.unique(array(doc, "skus"), "skus", "sku")
	specs := errs.unique(array(doc, "boxSpecs"), "boxSpecs", "id")
	errs.unique(array(doc, "vessels"), "vessels", "containerNo")
	errs.unique(array(doc, "inboundOrders"), "inboundOrders", "inboundNo")
	for i, v := range array(cfg, "warehouses") {
		errs.ref(v.(object), rowPath("config.warehouses", i), "group", groups)
	}
	for i, v := range array(cfg, "seasonFactors") {
		errs.ref(v.(object), rowPath("config.seasonFactors", i), "categoryId", cats)
	}
	policy := cfg["transferPolicy"].(object)
	stopped := map[string]bool{}
	for i, v := range array(policy, "stoppedGroups") {
		k := v.(string)
		if groups[k] == nil || stopped[k] {
			errs.add(rowPath("config.transferPolicy.stoppedGroups", i), "仓组不存在或重复")
		}
		stopped[k] = true
	}
	targets := array(policy, "targets")
	errs.unique(targets, "config.transferPolicy.targets", "group")
	for i, v := range targets {
		k := str(v.(object), "group")
		if groups[k] == nil || stopped[k] || groups[k]["stopShip"] == true {
			errs.add(rowPath("config.transferPolicy.targets", i)+".group", "承接仓不存在或已停发")
		}
	}
	for i, v := range array(doc, "skus") {
		r := v.(object)
		p := rowPath("skus", i)
		errs.ref(r, p, "categoryId", cats)
		if str(r, "boxSpecId") != "" {
			errs.ref(r, p, "boxSpecId", specs)
		}
		if str(r, "substituteMain") != "" {
			errs.ref(r, p, "substituteMain", skus)
		}
	}
	errs.stock(doc, skus, wh)
	pending := 0
	for i, v := range array(doc, "inboundOrders") {
		r := v.(object)
		p := rowPath("inboundOrders", i)
		errs.ref(r, p, "warehouseCode", wh)
		errs.ref(r, p, "group", groups)
		if w := wh[str(r, "warehouseCode")]; w != nil && w["group"] != r["group"] {
			errs.add(p+".group", "目标仓与仓组不一致")
		}
		status, _ := r["status"].(json.Number).Float64()
		if status == 1 || status == 2 {
			pending++
		}
		total := new(big.Rat)
		for j, line := range array(r, "lines") {
			l := line.(object)
			errs.ref(l, rowPath(p+".lines", j), "sku", skus)
			q, _ := new(big.Rat).SetString(l["qty"].(json.Number).String())
			if status == 2 {
				n, ok := l["received"].(json.Number)
				received, valid := new(big.Rat).SetString(n.String())
				if !ok || !valid || received.Sign() < 0 || received.Cmp(q) > 0 {
					errs.add(rowPath(p+".lines", j)+".received", "收货数量缺失或超过计划数量")
				}
			}
			total.Add(total, q)
		}
		qty, _ := new(big.Rat).SetString(r["qty"].(json.Number).String())
		if total.Cmp(qty) != 0 {
			errs.add(p+".qty", "整单数量与明细合计不一致")
		}
	}
	for name, key := range map[string]string{"outboundDaily": "sku", "outboundPlatformDaily": "platformCode"} {
		seen := map[[3]string]bool{}
		for i, v := range array(doc, name) {
			r := v.(object)
			p := rowPath(name, i)
			errs.ref(r, p, "group", groups)
			if key == "sku" {
				errs.ref(r, p, key, skus)
			}
			k := [3]string{str(r, "date"), str(r, "group"), str(r, key)}
			if k[0] > str(doc, "date") {
				errs.add(p+".date", "出库日期晚于截面日期")
			}
			if seen[k] {
				errs.add(p, "出库日记录重复")
			}
			seen[k] = true
		}
	}
	return pending
}

func validate(raw []byte) (snapshot, errorsList) {
	var result snapshot
	var errs errorsList
	value, err := js.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil || !utf8.Valid(raw) {
		return result, errorsList{{"$", "JSON 格式无效"}}
	}
	if err := snapshotSchema.Validate(value); err != nil {
		schemaFields(err.(*js.ValidationError), &errs)
		return result, errs
	}
	doc := value.(object)
	result.date = str(doc, "date")
	date, e := time.Parse(time.DateOnly, result.date)
	if e != nil || date.Year() == 0 {
		return result, errorsList{{"date", "业务日期无效"}}
	}
	cutoff := date.AddDate(0, 0, -int(date.Weekday())-1)
	if str(doc["meta"].(object), "cutoffDate") != cutoff.Format(time.DateOnly) {
		errs.add("meta.cutoffDate", "应为业务日期之前最近的周六 "+cutoff.Format(time.DateOnly))
	}
	pending := errs.references(doc)
	if len(errs) > 0 {
		return result, errs
	}
	result.counts = map[string]int{"inboundPending": pending}
	for k, field := range map[string]string{"skuCount": "skus", "stockRows": "stock", "inboundOrders": "inboundOrders", "outboundDailyRows": "outboundDaily", "vessels": "vessels", "purchases": "purchases", "boxSpecs": "boxSpecs"} {
		result.counts[k] = len(array(doc, field))
	}
	result.data, err = json.Marshal(doc)
	if err != nil || bytes.Contains(result.data, []byte{92, 'u', '0', '0', '0', '0'}) {
		return result, errorsList{{"$", "截面包含无效字符"}}
	}
	result.hash = fmt.Sprintf("%x", sha256.Sum256(result.data))
	return result, nil
}
