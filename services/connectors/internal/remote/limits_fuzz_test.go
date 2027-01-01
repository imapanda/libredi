package remote

import (
	"bytes"
	"encoding/binary"
	"io"
	"testing"
	"testing/iotest"
)

// packetsOf is a plain reading of a whole stream of SFTP packets: how many entries those of a
// listing say they hold.
func packetsOf(b []byte) int64 {
	var entries int64
	for len(b) >= 4 {
		length := int64(binary.BigEndian.Uint32(b))
		b = b[4:]
		body := b[:min(length, int64(len(b)))]
		if len(body) >= 9 && body[0] == packetName {
			entries += int64(binary.BigEndian.Uint32(body[5:]))
		}
		b = b[len(body):]
	}
	return entries
}

// However the stream is cut into reads, the entries counted are those of its packets, and its bytes
// go through unchanged.
func FuzzListingPackets(f *testing.F) {
	packet := func(kind byte, count uint32, more int) []byte {
		b := binary.BigEndian.AppendUint32(nil, uint32(9+more))
		b = append(b, kind, 0, 0, 0, 7)
		return append(binary.BigEndian.AppendUint32(b, count), make([]byte, more)...)
	}
	f.Add(slicesOf(packet(packetName, 100, 300), packet(101, 1, 0), packet(packetName, 2, 5)), uint8(3))
	f.Add([]byte{0, 0, 0, 0, 0, 0, 0, 1, packetName}, uint8(1))
	f.Add([]byte{255, 255, 255, 255, packetName, 0, 0, 0, 1, 0, 0, 0, 9}, uint8(2))
	f.Add([]byte{0, 0}, uint8(0))
	f.Fuzz(func(t *testing.T, stream []byte, chunk uint8) {
		want := packetsOf(stream)
		bound := &listingBound{}
		bound.start()
		r := &listingPackets{Reader: iotest.DataErrReader(bytes.NewReader(stream)), bound: bound}
		var out []byte
		buf := make([]byte, int(chunk)+1)
		var err error
		for reads := 0; err == nil; reads++ {
			if reads > len(stream)+1 {
				t.Fatal("the stream is never read to its end")
			}
			var n int
			n, err = r.Read(buf)
			out = append(out, buf[:n]...)
		}
		switch {
		case want > MaxListedFiles:
			if err != ErrListingTooLarge {
				t.Fatalf("%d entries went through: %v", want, err)
			}
		case err != io.EOF || !bytes.Equal(out, stream) || bound.entries != want:
			t.Fatalf("counted %d entries, want %d; %v", bound.entries, want, err)
		}
	})
}

func slicesOf(parts ...[]byte) []byte { return bytes.Join(parts, nil) }
