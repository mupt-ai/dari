package transcripts

// A reader for protobuf messages whose schema is not published: it walks the
// wire format and picks fields out by number.

// pbField is one field of a message: a varint's value, or the bytes of a
// string, a nested message, or a list of them.
type pbField struct {
	num   int
	value uint64
	bytes []byte
}

func pbVarint(b []byte) (uint64, int) {
	var v uint64
	for i := 0; i < len(b) && i < 10; i++ {
		v |= uint64(b[i]&0x7f) << (7 * uint(i))
		if b[i] < 0x80 {
			return v, i + 1
		}
	}
	return 0, 0
}

// pbFields is the fields of a message, up to anything malformed or cut short.
func pbFields(b []byte) []pbField {
	var fields []pbField
	for len(b) > 0 {
		key, n := pbVarint(b)
		if n == 0 || key>>3 == 0 {
			return fields
		}
		b = b[n:]
		f := pbField{num: int(key >> 3)}
		switch key & 7 {
		case 0:
			v, n := pbVarint(b)
			if n == 0 {
				return fields
			}
			f.value, b = v, b[n:]
		case 1:
			if len(b) < 8 {
				return fields
			}
			b = b[8:]
		case 5:
			if len(b) < 4 {
				return fields
			}
			b = b[4:]
		case 2:
			size, n := pbVarint(b)
			if n == 0 || uint64(len(b)-n) < size {
				return fields
			}
			f.bytes, b = b[n:n+int(size)], b[n+int(size):]
		default:
			return fields
		}
		fields = append(fields, f)
	}
	return fields
}

// pbAll is every field at path, a list of field numbers from the outer message
// inward. Only the last may repeat.
func pbAll(b []byte, path ...int) []pbField {
	var found []pbField
	for _, f := range pbFields(b) {
		if f.num != path[0] {
			continue
		}
		if len(path) > 1 {
			return pbAll(f.bytes, path[1:]...)
		}
		found = append(found, f)
	}
	return found
}

func pbInt(b []byte, path ...int) int64 {
	if found := pbAll(b, path...); len(found) > 0 {
		return int64(found[0].value)
	}
	return 0
}

func pbText(b []byte, path ...int) string {
	if found := pbAll(b, path...); len(found) > 0 {
		return string(found[0].bytes)
	}
	return ""
}
