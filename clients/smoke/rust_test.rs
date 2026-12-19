use floven_events::search_events::{
    self, CompletedProperties, IndexedProperties, IndexedSourcesValue,
};
use floven_events::{Client, DateTime, Delivery, Error, Identity, Options, Queue, QueueItem, Tracking, Utc};
use serde_json::Value;
use std::future::Future;
use std::pin::pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

fn block_on<F: Future>(future: F) -> F::Output {
    let mut cx = Context::from_waker(Waker::noop());
    let mut future = pin!(future);
    loop {
        if let Poll::Ready(output) = future.as_mut().poll(&mut cx) {
            return output;
        }
    }
}

#[derive(Clone)]
struct MemQueue {
    inner: Arc<Mutex<(Vec<QueueItem>, Option<String>)>>,
}

impl MemQueue {
    fn new(items: Vec<QueueItem>) -> Self {
        Self { inner: Arc::new(Mutex::new((items, None))) }
    }
    fn set_fail(&self, msg: Option<&str>) {
        self.inner.lock().unwrap().1 = msg.map(str::to_string);
    }
    fn len(&self) -> usize {
        self.inner.lock().unwrap().0.len()
    }
}

impl Queue for MemQueue {
    fn load(&mut self) -> Result<Vec<QueueItem>, Error> {
        Ok(self.inner.lock().unwrap().0.clone())
    }
    fn save(&mut self, items: &[QueueItem]) -> Result<(), Error> {
        let mut guard = self.inner.lock().unwrap();
        if let Some(ref err) = guard.1 {
            return Err(Error::Storage(err.clone()));
        }
        guard.0 = items.to_vec();
        Ok(())
    }
}

#[test]
fn vectors_and_client_behave_consistently() {
    let path = std::env::var("FLOVEN_VECTORS").expect("FLOVEN_VECTORS env var is required");
    let raw = std::fs::read_to_string(path).expect("read vectors.json");
    let vectors: Value = serde_json::from_str(&raw).expect("parse vectors.json");
    let previous = serde_json::to_string_pretty(&vectors["previous"]).unwrap();

    let when = DateTime::<Utc>::from_timestamp(1_797_552_000, 0).unwrap();
    let identity = Identity { id: "example-1".into(), occurred_at: when };

    let arrays = search_events::indexed(
        &identity,
        IndexedProperties {
            tags: vec!["red".into(), "blue".into()],
            ranks: vec![1, 10],
            sources: vec![IndexedSourcesValue::Value1Manual],
            flags: Some(vec![false, true]),
        },
    )
    .expect("indexed");
    assert_eq!(serde_json::from_str::<Value>(arrays.body()).unwrap(), vectors["arrays"]);

    // Validation failures.
    for invalid_tags in [vec!["a", "b", "c"], vec!["A"], vec!["toolong"]] {
        let res = search_events::indexed(
            &identity,
            IndexedProperties {
                tags: invalid_tags.into_iter().map(String::from).collect(),
                ranks: vec![],
                sources: vec![],
                flags: None,
            },
        );
        assert_eq!(res.unwrap_err(), Error::InvalidProperties);
    }
    assert_eq!(
        search_events::indexed(
            &identity,
            IndexedProperties { tags: vec![], ranks: vec![0], sources: vec![], flags: None },
        )
        .unwrap_err(),
        Error::InvalidProperties
    );

    let current = search_events::completed(
        &identity,
        CompletedProperties { has_results: false, count: 0, source: None, bucket: None },
    )
    .expect("completed");
    assert_eq!(serde_json::from_str::<Value>(current.body()).unwrap(), vectors["current"]);

    assert_eq!(
        search_events::completed(
            &identity,
            CompletedProperties {
                has_results: false,
                count: 0,
                source: None,
                bucket: Some("A".into()),
            },
        )
        .unwrap_err(),
        Error::InvalidProperties
    );
    assert_eq!(
        search_events::completed(
            &Identity { id: "".into(), occurred_at: when },
            CompletedProperties { has_results: false, count: 0, source: None, bucket: None },
        )
        .unwrap_err(),
        Error::InvalidIdentity
    );

    // Byte-exact replay + ordering.
    let queue = MemQueue::new(vec![QueueItem {
        channel: "search".into(),
        body: previous.clone(),
        queued_at_ms: 1000,
    }]);
    let sent: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let sent_sink = sent.clone();
    let client = Client::new(
        move |channel, body| {
            let sent_sink = sent_sink.clone();
            async move {
                assert_eq!(channel, "search");
                sent_sink.lock().unwrap().push(body);
                Delivery::Accepted
            }
        },
        Options {
            queue: Some(Box::new(queue.clone())),
            now: Box::new(|| 1001),
            ..Options::default()
        },
    )
    .expect("Client::new");

    assert_eq!(block_on(client.track(&current)).unwrap(), Tracking::Queued);
    assert_eq!(block_on(client.flush()).unwrap(), 2);
    assert_eq!(*sent.lock().unwrap(), vec![previous, current.body().to_string()]);

    // Consent revocation with storage failure must block re-grant until erasure succeeds.
    assert_eq!(block_on(client.track(&current)).unwrap(), Tracking::Queued);
    queue.set_fail(Some("disk full"));
    assert!(matches!(client.set_consent(false), Err(Error::Storage(_))));
    assert_eq!(block_on(client.track(&current)).unwrap(), Tracking::Denied);
    assert!(matches!(client.set_consent(true), Err(Error::Storage(_))));
    assert_eq!(block_on(client.track(&current)).unwrap(), Tracking::Denied);

    queue.set_fail(None);
    client.set_consent(true).expect("set_consent(true) after recovery");
    assert_eq!(queue.len(), 0);
    assert_eq!(block_on(client.flush()).unwrap(), 0);

    println!("Rust vectors passed");
}
