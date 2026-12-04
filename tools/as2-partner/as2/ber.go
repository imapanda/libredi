package as2

import (
	"errors"
	"fmt"
)

// berToDER rewrites BER as DER, for what encoding/asn1 can read: definite lengths, and
// constructed octet strings joined into primitive ones. BouncyCastle, and so OpenAS2,
// writes CMS structures with indefinite lengths. It handles single-byte tags only, which
// is all CMS uses.
func berToDER(ber []byte) ([]byte, error) {
	out, rest, err := berNode(ber, 0)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrFormat, err)
	}
	if len(rest) != 0 {
		return nil, fmt.Errorf("%w: data after the structure", ErrFormat)
	}
	return out, nil
}

const berMaxDepth = 32

var errBER = errors.New("malformed BER")

// berNode reads one element from b and returns it as DER, with what follows it.
func berNode(b []byte, depth int) (der, rest []byte, err error) {
	if depth > berMaxDepth {
		return nil, nil, fmt.Errorf("%w: nested too deep", errBER)
	}
	if len(b) < 2 {
		return nil, nil, errBER
	}
	tag := b[0]
	if tag&0x1f == 0x1f {
		return nil, nil, fmt.Errorf("%w: multi-byte tag", errBER)
	}
	constructed := tag&0x20 != 0
	l := int(b[1])
	b = b[2:]
	if l == 0x80 { // indefinite: elements until 00 00
		if !constructed {
			return nil, nil, fmt.Errorf("%w: indefinite primitive", errBER)
		}
		var children [][]byte
		for {
			if len(b) >= 2 && b[0] == 0 && b[1] == 0 {
				b = b[2:]
				break
			}
			child, r, err := berNode(b, depth+1)
			if err != nil {
				return nil, nil, err
			}
			children, b = append(children, child), r
		}
		return derConstructed(tag, children), b, nil
	}
	if l&0x80 != 0 {
		n := l & 0x7f
		if n == 0 || n > 4 || len(b) < n {
			return nil, nil, fmt.Errorf("%w: length", errBER)
		}
		l = 0
		for _, c := range b[:n] {
			l = l<<8 | int(c)
		}
		b = b[n:]
	}
	if l < 0 || len(b) < l {
		return nil, nil, fmt.Errorf("%w: truncated", errBER)
	}
	value, rest := b[:l], b[l:]
	if !constructed {
		return derTLV(tag, value), rest, nil
	}
	var children [][]byte
	for len(value) > 0 {
		child, r, err := berNode(value, depth+1)
		if err != nil {
			return nil, nil, err
		}
		children, value = append(children, child), r
	}
	return derConstructed(tag, children), rest, nil
}

// derConstructed encodes a constructed element from its DER children; a constructed
// OCTET STRING becomes the primitive one of its joined pieces.
func derConstructed(tag byte, children [][]byte) []byte {
	if tag == 0x24 {
		var joined []byte
		for _, c := range children {
			_, v := derValue(c)
			joined = append(joined, v...)
		}
		return derTLV(0x04, joined)
	}
	var value []byte
	for _, c := range children {
		value = append(value, c...)
	}
	return derTLV(tag, value)
}

// derValue splits a DER element made by derTLV into its tag and value.
func derValue(der []byte) (byte, []byte) {
	l := int(der[1])
	if l&0x80 == 0 {
		return der[0], der[2:]
	}
	return der[0], der[2+l&0x7f:]
}

func derTLV(tag byte, value []byte) []byte {
	n := len(value)
	var out []byte
	switch {
	case n < 0x80:
		out = []byte{tag, byte(n)}
	case n < 1<<8:
		out = []byte{tag, 0x81, byte(n)}
	case n < 1<<16:
		out = []byte{tag, 0x82, byte(n >> 8), byte(n)}
	case n < 1<<24:
		out = []byte{tag, 0x83, byte(n >> 16), byte(n >> 8), byte(n)}
	default:
		out = []byte{tag, 0x84, byte(n >> 24), byte(n >> 16), byte(n >> 8), byte(n)}
	}
	return append(out, value...)
}
