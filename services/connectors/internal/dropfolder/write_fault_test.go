package dropfolder

import (
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"testing/iotest"
)

type readerFunc func(b []byte) (int, error)

func (f readerFunc) Read(b []byte) (int, error) { return f(b) }

// The ERP never sees a part of a file, nor a marker that announces one: when the archive fails
// half-way, or the connectors stop, the folder is as it was (#610).
func TestWriteLeavesNothingOfAFileItCouldNotReadWhole(t *testing.T) {
	for _, c := range []Config{{}, {Pickup: PickupMarker, MarkerSuffix: ".ready"}} {
		t.Run("the archive fails/"+string(c.Pickup), func(t *testing.T) {
			c.Dir = t.TempDir()
			cut := errors.New("input/output error")
			err := Write(t.Context(), c, "order.csv", io.MultiReader(strings.NewReader("a;b\n"), iotest.ErrReader(cut)))
			if got := files(t, c.Dir); !errors.Is(err, cut) || len(got) != 0 {
				t.Fatalf("got %v, and the folder holds %v; want the failure and nothing", err, got)
			}
		})
		t.Run("the connectors stop/"+string(c.Pickup), func(t *testing.T) {
			c.Dir = t.TempDir()
			ctx, stop := context.WithCancel(t.Context())
			defer stop()
			rest := strings.NewReader("a;b\nc;d\n")
			err := Write(ctx, c, "order.csv", readerFunc(func(b []byte) (int, error) {
				stop()
				return rest.Read(b[:min(len(b), 4)])
			}))
			if got := files(t, c.Dir); !errors.Is(err, context.Canceled) || len(got) != 0 {
				t.Fatalf("got %v, and the folder holds %v; want the stop and nothing", err, got)
			}
		})
	}
}
