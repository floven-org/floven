package events

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"sync"
	"testing"
	"time"
)

type memQueue struct {
	mu      sync.Mutex
	items   []QueueItem
	failErr error
}

func (q *memQueue) Load(_ context.Context) ([]QueueItem, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	out := make([]QueueItem, len(q.items))
	copy(out, q.items)
	return out, nil
}

func (q *memQueue) Save(_ context.Context, items []QueueItem) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.failErr != nil {
		return q.failErr
	}
	q.items = make([]QueueItem, len(items))
	copy(q.items, items)
	return nil
}

func mustJSONEqual(t *testing.T, got string, want any) {
	t.Helper()
	var actual any
	if err := json.Unmarshal([]byte(got), &actual); err != nil {
		t.Fatalf("unmarshal actual: %v", err)
	}
	if !reflect.DeepEqual(actual, want) {
		t.Fatalf("json mismatch:\ngot:  %#v\nwant: %#v", actual, want)
	}
}

func TestVectorsAndClient(t *testing.T) {
	vectorsPath := os.Getenv("FLOVEN_VECTORS")
	if vectorsPath == "" {
		t.Fatal("FLOVEN_VECTORS env var is required")
	}
	raw, err := os.ReadFile(vectorsPath)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var vectors map[string]any
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatalf("parse vectors: %v", err)
	}
	previousBytes, err := json.MarshalIndent(vectors["previous"], "", "  ")
	if err != nil {
		t.Fatalf("marshal previous: %v", err)
	}
	previous := string(previousBytes)

	when := time.Date(2026, 12, 18, 0, 0, 0, 0, time.UTC)
	identity := Identity{ID: "example-1", OccurredAt: when}

	flags := []bool{false, true}
	arrays, err := SearchEvents.Indexed(identity, SearchEventsIndexedProperties{
		Tags:    []string{"red", "blue"},
		Ranks:   []int64{1, 10},
		Sources: []SearchEventsIndexedSourcesValue{SearchEventsIndexedSourcesValue1Manual},
		Flags:   &flags,
	})
	if err != nil {
		t.Fatalf("indexed: %v", err)
	}
	mustJSONEqual(t, arrays.Body(), vectors["arrays"])

	// Nil slices must serialize as [] rather than null.
	emptyArrays, err := SearchEvents.Indexed(identity, SearchEventsIndexedProperties{})
	if err != nil {
		t.Fatalf("empty indexed: %v", err)
	}
	mustJSONEqual(t, emptyArrays.Body(), map[string]any{
		"id":         "example-1",
		"event":      "search_indexed",
		"occurredAt": "2026-12-18T00:00:00.000Z",
		"version":    float64(1),
		"properties": map[string]any{
			"tags":    []any{},
			"ranks":   []any{},
			"sources": []any{},
		},
	})

	// Validation errors.
	for _, invalid := range []SearchEventsIndexedProperties{
		{Tags: []string{"a", "b", "c"}},
		{Tags: []string{"A"}},
		{Tags: []string{"toolong"}},
		{Ranks: []int64{0}},
		{Sources: []SearchEventsIndexedSourcesValue{"bogus"}},
		{Sources: []SearchEventsIndexedSourcesValue{""}},
	} {
		if _, err := SearchEvents.Indexed(identity, invalid); !errors.Is(err, ErrInvalidProperties) {
			t.Fatalf("expected ErrInvalidProperties for %#v, got %v", invalid, err)
		}
	}

	current, err := SearchEvents.Completed(identity, SearchEventsCompletedProperties{
		HasResults: false,
		Count:      0,
	})
	if err != nil {
		t.Fatalf("completed: %v", err)
	}
	mustJSONEqual(t, current.Body(), vectors["current"])

	badBucket := "A"
	if _, err := SearchEvents.Completed(identity, SearchEventsCompletedProperties{
		HasResults: false, Count: 0, Bucket: &badBucket,
	}); !errors.Is(err, ErrInvalidProperties) {
		t.Fatalf("expected ErrInvalidProperties for bad bucket, got %v", err)
	}
	badSource := SearchEventsCompletedSourceValue("invalid")
	if _, err := SearchEvents.Completed(identity, SearchEventsCompletedProperties{
		HasResults: false, Count: 0, Source: &badSource,
	}); !errors.Is(err, ErrInvalidProperties) {
		t.Fatalf("expected ErrInvalidProperties for bad enum, got %v", err)
	}
	if _, err := SearchEvents.Completed(Identity{ID: "", OccurredAt: when}, SearchEventsCompletedProperties{}); !errors.Is(err, ErrInvalidIdentity) {
		t.Fatalf("expected ErrInvalidIdentity, got %v", err)
	}

	// Byte-exact replay + ordering + consent revocation.
	ctx := context.Background()
	queue := &memQueue{items: []QueueItem{{Channel: "search", Body: previous, QueuedAt: 1000}}}
	var sentMu sync.Mutex
	var sent []string
	client, err := NewClient(Options{
		Queue: queue,
		Now:   func() time.Time { return time.UnixMilli(1001) },
		Send: func(_ context.Context, channel, body string) Delivery {
			if channel != "search" {
				t.Errorf("unexpected channel %q", channel)
			}
			sentMu.Lock()
			sent = append(sent, body)
			sentMu.Unlock()
			return Accepted
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	if d, err := client.Track(ctx, current); err != nil || d != Queued {
		t.Fatalf("Track: got (%q, %v), want (queued, nil)", d, err)
	}
	if n, err := client.Flush(ctx); err != nil || n != 2 {
		t.Fatalf("Flush: got (%d, %v), want (2, nil)", n, err)
	}
	if !reflect.DeepEqual(sent, []string{previous, current.Body()}) {
		t.Fatalf("replay mismatch: got %#v", sent)
	}

	// Consent revocation with storage failure must block re-grant until erasure succeeds.
	if d, err := client.Track(ctx, current); err != nil || d != Queued {
		t.Fatalf("Track before revoke: (%q, %v)", d, err)
	}
	storageErr := errors.New("disk full")
	queue.failErr = storageErr
	if err := client.SetConsent(ctx, false); !errors.Is(err, storageErr) {
		t.Fatalf("SetConsent(false) expected storage error, got %v", err)
	}
	if d, err := client.Track(ctx, current); err != nil || d != Denied {
		t.Fatalf("Track while denied: got (%q, %v)", d, err)
	}
	if err := client.SetConsent(ctx, true); !errors.Is(err, storageErr) {
		t.Fatalf("SetConsent(true) must stay blocked while purge fails, got %v", err)
	}
	if d, err := client.Track(ctx, current); err != nil || d != Denied {
		t.Fatalf("Track must remain denied after failed re-grant: got (%q, %v)", d, err)
	}

	queue.failErr = nil
	if err := client.SetConsent(ctx, true); err != nil {
		t.Fatalf("SetConsent(true) after recovery: %v", err)
	}
	if len(queue.items) != 0 {
		t.Fatalf("queue should be erased, got %d items", len(queue.items))
	}
	if n, err := client.Flush(ctx); err != nil || n != 0 {
		t.Fatalf("Flush after recovery should send 0 stale items, got (%d, %v)", n, err)
	}

	// Context cancellation stops Track and Flush cleanly.
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := client.Track(cancelled, current); !errors.Is(err, context.Canceled) {
		t.Fatalf("Track with cancelled ctx: got %v", err)
	}
	if _, err := client.Track(ctx, current); err != nil {
		t.Fatalf("Track: %v", err)
	}
	if n, err := client.Flush(cancelled); !errors.Is(err, context.Canceled) || n != 0 {
		t.Fatalf("Flush with cancelled ctx: got (%d, %v)", n, err)
	}

	// Concurrent Track and Flush under -race.
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = client.Track(ctx, current)
			_, _ = client.Flush(ctx)
		}()
	}
	wg.Wait()
	if _, err := client.Flush(ctx); err != nil {
		t.Fatalf("final Flush: %v", err)
	}
}
