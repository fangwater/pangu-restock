package main

import (
	"bytes"
	"crypto/ed25519"
	_ "embed"
	"encoding/pem"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

//go:embed ops/snapshots.py
var cli []byte

//go:embed examples/snapshot.example.json
var fixture []byte

//go:embed tests/client.py
var clientTest []byte

func TestHTTPSClient(t *testing.T) {
	python := os.Getenv("RESTOCK_TEST_PYTHON")
	if python == "" {
		t.Skip("set RESTOCK_TEST_PYTHON to run HTTPS client tests")
	}
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	s := server{testDB(t), []string{"tester"}, t.TempDir(), pub}
	ts := httptest.NewTLSServer(s.routes())
	defer ts.Close()
	dir := t.TempDir()
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: ts.Certificate().Raw})
	for name, body := range map[string][]byte{"snapshots.py": cli, "fixture.json": fixture, "client.py": clientTest, "ca.pem": cert} {
		if err = os.WriteFile(filepath.Join(dir, name), body, 0600); err != nil {
			t.Fatal(err)
		}
	}
	cmd := exec.Command(python, "client.py", ts.URL)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "SSL_CERT_FILE="+filepath.Join(dir, "ca.pem"), "NO_PROXY=127.0.0.1")
	cmd.Stdin = bytes.NewReader(priv.Seed())
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("client test: %v\n%s", err, out)
	}
}
