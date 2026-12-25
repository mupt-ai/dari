package transcripts

import (
	"encoding/json"
	"regexp"
	"strings"
)

const redacted = "[redacted]"

var (
	privateKey = regexp.MustCompile(`(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)`)
	authHeader = regexp.MustCompile(`(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}`)
	// The name may be part of a longer one, as in STRIPE_SECRET_KEY.
	secretName = `[A-Za-z0-9_.-]*(?:token|secret|passwd|password|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)(?:[_-](?:key|value|id))?`
	// A value of a few characters, a number, or a call is code or a count, not
	// a secret.
	secretPair = regexp.MustCompile(`(?i)(` + secretName + `\\?["']?\s*[=:]\s*)(\\?"[^"\\]{6,}\\?"|'[^']{6,}'|[^\s"'\\,;&(){}\[\]<>$]{8,})`)
	secretKey  = regexp.MustCompile(`(?i)^` + secretName + `$`)
	knownKey   = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{16,}|[rs]k_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|npm_[A-Za-z0-9]{30,}|dari_[A-Za-z0-9_-]{20,})`)
	webToken   = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`)
	urlLogin   = regexp.MustCompile(`://[^/\s:@]*:[^/\s@]+@`)
)

// redact blanks the parts of a text that look like credentials.
func redact(text string) string {
	text = privateKey.ReplaceAllString(text, redacted)
	text = authHeader.ReplaceAllString(text, "${1} "+redacted)
	text = webToken.ReplaceAllString(text, redacted)
	text = knownKey.ReplaceAllString(text, redacted)
	text = urlLogin.ReplaceAllString(text, "://"+redacted+"@")
	return secretPair.ReplaceAllString(text, "${1}"+redacted)
}

func redactEvent(event *Event) {
	event.Text, event.Error, event.Input = redact(event.Text), redact(event.Error), redactJSON(event.Input)
	for i := range event.Context {
		redactEvent(&event.Context[i])
	}
}

// redactJSON redacts the strings in a tool call's input, and any value whose
// name says it is a secret. Input with nothing to redact is left as it is.
func redactJSON(input json.RawMessage) json.RawMessage {
	var value any
	decoder := json.NewDecoder(strings.NewReader(string(input)))
	decoder.UseNumber()
	if decoder.Decode(&value) != nil {
		return input
	}
	changed := false
	var walk func(any) any
	walk = func(value any) any {
		switch v := value.(type) {
		case string:
			clean := redact(v)
			changed = changed || clean != v
			return clean
		case []any:
			for i := range v {
				v[i] = walk(v[i])
			}
		case map[string]any:
			for name, inner := range v {
				if text, ok := inner.(string); ok && text != "" && secretKey.MatchString(name) {
					v[name], changed = redacted, true
					continue
				}
				v[name] = walk(inner)
			}
		}
		return value
	}
	value = walk(value)
	if !changed {
		return input
	}
	clean, err := json.Marshal(value)
	if err != nil {
		return input
	}
	return clean
}
