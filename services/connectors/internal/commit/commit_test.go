package commit

import (
	"context"
	"errors"
	"testing"
)

func closed(c <-chan struct{}) bool {
	select {
	case <-c:
		return true
	default:
		return false
	}
}

func TestAStepUnderWayEndsAndNoOtherBegins(t *testing.T) {
	var m Marker
	ctx := With(context.Background(), &m)
	end, err := Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	idle := m.Close()
	if closed(idle) || closed(m.Close()) {
		t.Fatal("idle while a step is under way")
	}
	if _, err := Begin(ctx); !errors.Is(err, ErrStopping) {
		t.Fatalf("Begin() once closed = %v, want ErrStopping", err)
	}
	end()
	if !closed(idle) {
		t.Fatal("not idle once the step has ended")
	}
}

func TestCloseIsIdleAtOnceWithoutAStep(t *testing.T) {
	var m Marker
	end, err := Begin(With(context.Background(), &m))
	if err != nil {
		t.Fatal(err)
	}
	end()
	if !closed(m.Close()) {
		t.Fatal("not idle although no step is under way")
	}
}

func TestBeginWithoutAMarkerDoesNothing(t *testing.T) {
	end, err := Begin(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	end()
}
