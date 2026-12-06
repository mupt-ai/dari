package gateway

import (
	"os"
	"testing"
)

func TestPrivateSessionIsLetOutUntilItEnds(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	const token = "0123456789abcdef0123456789abcdef"
	end, err := RegisterPrivateSession(token, PrivateSession{Model: "dari/model/local/m", EscalateTo: "dari/routing"})
	if err != nil {
		t.Fatal(err)
	}
	if session, err := ReadPrivateSession(token); err != nil || session.Escalated || session.PID != os.Getpid() {
		t.Fatalf("registered %+v: %v", session, err)
	}
	if err := EscalatePrivateSession(token); err != nil {
		t.Fatal(err)
	}
	if session, err := ReadPrivateSession(token); err != nil || !session.Escalated || session.Model != "dari/model/local/m" {
		t.Fatalf("let out %+v: %v", session, err)
	}
	end()
	if err := EscalatePrivateSession(token); err == nil {
		t.Fatal("an ended session was let out")
	}
	cmd, err := command(Settings{LocalKey: "k"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	p, _ := paths()
	for _, entry := range cmd.Env {
		if entry == "DARI_GATEWAY_PRIVATE_SESSIONS="+privateSessionsDir(p) {
			return
		}
	}
	t.Fatalf("the gateway is not told where private sessions are: %v", cmd.Env)
}
