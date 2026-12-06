package gateway

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

// PrivateSession is a launch with --private. The gateway serves its requests,
// which come in under `/private/<token>`, on Model alone and keeps them out of
// Activity. Once the user lets the agent leave private mode (Escalated),
// requests for Model are served on EscalateTo and every other model as named,
// still out of Activity.
type PrivateSession struct {
	// Model is the local model the launch starts on, as the agent names it.
	Model string `json:"model"`
	// EscalateTo is the model the launch would have started on without
	// --private.
	EscalateTo string `json:"escalateTo"`
	Escalated  bool   `json:"escalated"`
	// PID is the launch's process: the gateway refuses a session whose launch
	// died without unregistering it.
	PID int `json:"pid"`
}

func privateSessionsDir(p localPaths) string {
	return filepath.Join(filepath.Dir(p.db), "private-sessions")
}

func privateSessionPath(token string) (string, error) {
	p, err := paths()
	if err != nil {
		return "", err
	}
	return filepath.Join(privateSessionsDir(p), token+".json"), nil
}

// RegisterPrivateSession starts the session the token names and returns what
// ends it.
func RegisterPrivateSession(token string, session PrivateSession) (func(), error) {
	path, err := privateSessionPath(token)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	session.PID = os.Getpid()
	if err := writePrivateSession(path, session); err != nil {
		return nil, err
	}
	return func() { os.Remove(path) }, nil
}

// ReadPrivateSession is the session the token names.
func ReadPrivateSession(token string) (PrivateSession, error) {
	path, err := privateSessionPath(token)
	if err != nil {
		return PrivateSession{}, err
	}
	var session PrivateSession
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return PrivateSession{}, errors.New("this private session has ended")
	}
	if err == nil {
		err = json.Unmarshal(data, &session)
	}
	return session, err
}

// EscalatePrivateSession lets the session's agent leave private mode.
func EscalatePrivateSession(token string) error {
	session, err := ReadPrivateSession(token)
	if err != nil {
		return err
	}
	session.Escalated = true
	path, err := privateSessionPath(token)
	if err != nil {
		return err
	}
	return writePrivateSession(path, session)
}

// writePrivateSession writes the whole file and then renames it into place,
// so the gateway never reads half of one.
func writePrivateSession(path string, session PrivateSession) error {
	data, err := json.Marshal(session)
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(path), "*.tmp")
	if err != nil {
		return err
	}
	_, err = file.Write(data)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(file.Name(), path)
	}
	if err != nil {
		os.Remove(file.Name())
	}
	return err
}
