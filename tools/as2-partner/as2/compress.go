package as2

import (
	"bytes"
	"compress/zlib"
	"encoding/asn1"
	"fmt"
	"io"
)

// CMS CompressedData (RFC 3274) with zlib, as AS2 compression uses it (RFC 5402).
var (
	oidCompressedData = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 16, 1, 9}
	oidZlibCompress   = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 16, 3, 8}
	oidData           = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 7, 1}
)

type algorithmIdentifier struct {
	Algorithm asn1.ObjectIdentifier
}

type encapContentInfo struct {
	EContentType asn1.ObjectIdentifier
	EContent     []byte `asn1:"explicit,optional,tag:0"`
}

type compressedData struct {
	Version              int
	CompressionAlgorithm algorithmIdentifier
	EncapContentInfo     encapContentInfo
}

// contentInfo holds its content in a [0] EXPLICIT field, written by hand as a
// context-specific RawValue (encoding/asn1 does not pair explicit tags with RawValue).
type contentInfo struct {
	ContentType asn1.ObjectIdentifier
	Content     asn1.RawValue
}

// MaxDecompressed caps what a compressed message may expand to, against zip bombs.
const MaxDecompressed = 200 << 20

func compressCMS(content []byte) ([]byte, error) {
	var z bytes.Buffer
	w := zlib.NewWriter(&z)
	if _, err := w.Write(content); err != nil {
		return nil, err
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	inner, err := asn1.Marshal(compressedData{
		Version:              0,
		CompressionAlgorithm: algorithmIdentifier{Algorithm: oidZlibCompress},
		EncapContentInfo:     encapContentInfo{EContentType: oidData, EContent: z.Bytes()},
	})
	if err != nil {
		return nil, err
	}
	return asn1.Marshal(contentInfo{ContentType: oidCompressedData,
		Content: asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 0, IsCompound: true, Bytes: inner}})
}

func decompressCMS(ber []byte) ([]byte, error) {
	der, err := berToDER(ber) // OpenAS2 writes indefinite lengths
	if err != nil {
		return nil, err
	}
	var ci contentInfo
	if rest, err := asn1.Unmarshal(der, &ci); err != nil || len(rest) != 0 || !ci.ContentType.Equal(oidCompressedData) ||
		ci.Content.Class != asn1.ClassContextSpecific || ci.Content.Tag != 0 {
		return nil, fmt.Errorf("%w: not CMS compressed data", ErrFormat)
	}
	var cd compressedData
	if _, err := asn1.Unmarshal(ci.Content.Bytes, &cd); err != nil {
		return nil, fmt.Errorf("%w: compressed data: %w", ErrFormat, err)
	}
	if !cd.CompressionAlgorithm.Algorithm.Equal(oidZlibCompress) {
		return nil, fmt.Errorf("%w: compression %v", ErrFormat, cd.CompressionAlgorithm.Algorithm)
	}
	r, err := zlib.NewReader(bytes.NewReader(cd.EncapContentInfo.EContent))
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrFormat, err)
	}
	out, err := io.ReadAll(io.LimitReader(r, MaxDecompressed+1))
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrFormat, err)
	}
	if len(out) > MaxDecompressed {
		return nil, fmt.Errorf("%w: expands past %d bytes", ErrFormat, MaxDecompressed)
	}
	return out, nil
}

// compressedEntity wraps a MIME entity in an application/pkcs7-mime compressed-data
// entity, with its headers.
func compressedEntity(ent []byte) ([]byte, error) {
	der, err := compressCMS(ent)
	if err != nil {
		return nil, err
	}
	head := "Content-Type: application/pkcs7-mime; smime-type=compressed-data; name=smime.p7z\r\n" +
		"Content-Transfer-Encoding: binary\r\nContent-Disposition: attachment; filename=smime.p7z\r\n\r\n"
	return append([]byte(head), der...), nil
}

// isCompressed reports whether e is an S/MIME compressed-data entity.
func isCompressed(e entity) bool {
	ct := e.header["content-type"]
	return mediaType(ct) == "application/pkcs7-mime" && param(ct, "smime-type") == "compressed-data"
}

// uncompress returns the MIME entity inside a compressed-data entity.
func uncompress(e entity) ([]byte, error) {
	der, err := decodeBody(e)
	if err != nil {
		return nil, err
	}
	return decompressCMS(der)
}
