//! Fixed ring of outgoing datagrams between the threads that produce frames and the one that sends.
//!
//! Every slot is allocated once, at construction; pushing copies into a free slot and taking swaps a
//! slot with the sender's spare, so nothing is allocated while the station runs. When the ring is full,
//! the oldest datagram is dropped to make room: the newest data is worth most for a live stream, and
//! the queue can never hold more than `slots` datagrams (a latency bound as well as a memory bound).

use alloc::boxed::Box;
use alloc::vec;
use alloc::vec::Vec;

/// One datagram buffer: bytes, how many protocol frames it carries, and when it was queued.
pub struct Datagram {
    buf: Box<[u8]>,
    len: usize,
    frames: u32,
    queued_ms: u32,
}

impl Datagram {
    pub fn new(capacity: usize) -> Self {
        Self { buf: vec![0u8; capacity].into_boxed_slice(), len: 0, frames: 0, queued_ms: 0 }
    }

    pub fn bytes(&self) -> &[u8] {
        &self.buf[..self.len]
    }

    pub fn frames(&self) -> u32 {
        self.frames
    }

    /// `now_ms` (any wrapping millisecond clock) when it was pushed.
    pub fn queued_ms(&self) -> u32 {
        self.queued_ms
    }

    /// Milliseconds since it was pushed (wrapping clock).
    pub fn age_ms(&self, now_ms: u32) -> u32 {
        now_ms.wrapping_sub(self.queued_ms)
    }
}

/// The data does not fit one slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TooLong;

pub struct DatagramRing {
    slots: Vec<Datagram>,
    /// Index of the oldest queued datagram.
    head: usize,
    len: usize,
}

impl DatagramRing {
    /// `slots` buffers of `capacity` bytes each.
    pub fn new(slots: usize, capacity: usize) -> Self {
        assert!(slots > 0 && capacity > 0, "a datagram ring needs slots and room in them");
        Self { slots: (0..slots).map(|_| Datagram::new(capacity)).collect(), head: 0, len: 0 }
    }

    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Bytes one slot holds.
    pub fn capacity(&self) -> usize {
        self.slots[0].buf.len()
    }

    /// Queue a copy of `data` (`frames` protocol frames). When the ring is full, the oldest datagram is
    /// dropped first and its frame count returned. `data` longer than a slot is refused (`Err`).
    pub fn push(&mut self, data: &[u8], frames: u32, now_ms: u32) -> Result<Option<u32>, TooLong> {
        if data.len() > self.capacity() {
            return Err(TooLong);
        }
        let mut evicted = None;
        if self.len == self.slots.len() {
            evicted = Some(self.slots[self.head].frames);
            self.head = (self.head + 1) % self.slots.len();
            self.len -= 1;
        }
        let tail = (self.head + self.len) % self.slots.len();
        let slot = &mut self.slots[tail];
        slot.buf[..data.len()].copy_from_slice(data);
        slot.len = data.len();
        slot.frames = frames;
        slot.queued_ms = now_ms;
        self.len += 1;
        Ok(evicted)
    }

    /// Move the oldest datagram into `spare` (a buffer of the same capacity, from [`Datagram::new`]);
    /// `spare`'s old buffer takes its place in the ring. False when the ring is empty.
    pub fn take_into(&mut self, spare: &mut Datagram) -> bool {
        if self.len == 0 {
            return false;
        }
        assert_eq!(spare.buf.len(), self.capacity(), "spare datagram has another capacity than the ring");
        core::mem::swap(&mut self.slots[self.head], spare);
        self.head = (self.head + 1) % self.slots.len();
        self.len -= 1;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn take(r: &mut DatagramRing) -> Option<(std::vec::Vec<u8>, u32, u32)> {
        let mut d = Datagram::new(r.capacity());
        r.take_into(&mut d).then(|| (d.bytes().to_vec(), d.frames(), d.queued_ms()))
    }

    #[test]
    fn first_in_first_out() {
        let mut r = DatagramRing::new(3, 8);
        assert_eq!(r.push(b"ab", 1, 10), Ok(None));
        assert_eq!(r.push(b"cde", 2, 11), Ok(None));
        assert_eq!(take(&mut r), Some((b"ab".to_vec(), 1, 10)));
        assert_eq!(r.push(b"f", 1, 12), Ok(None));
        assert_eq!(take(&mut r), Some((b"cde".to_vec(), 2, 11)));
        assert_eq!(take(&mut r), Some((b"f".to_vec(), 1, 12)));
        assert_eq!(take(&mut r), None);
        assert!(r.is_empty());
    }

    #[test]
    fn a_full_ring_drops_the_oldest() {
        let mut r = DatagramRing::new(2, 8);
        r.push(b"1", 3, 0).unwrap();
        r.push(b"2", 4, 0).unwrap();
        assert_eq!(r.push(b"3", 5, 0), Ok(Some(3)));
        assert_eq!(r.push(b"4", 6, 0), Ok(Some(4)));
        assert_eq!(r.len(), 2);
        assert_eq!(take(&mut r).unwrap().0, b"3");
        assert_eq!(take(&mut r).unwrap().0, b"4");
    }

    #[test]
    fn oversized_data_is_refused_and_changes_nothing() {
        let mut r = DatagramRing::new(2, 4);
        r.push(b"ok", 1, 0).unwrap();
        assert_eq!(r.push(b"too long", 1, 0), Err(TooLong));
        assert_eq!(r.len(), 1);
    }

    #[test]
    fn swapped_buffers_keep_working_and_shorter_data_does_not_leak_old_bytes() {
        let mut r = DatagramRing::new(2, 8);
        let mut spare = Datagram::new(8);
        for round in 0..10u8 {
            r.push(&[round; 8], 1, 0).unwrap();
            r.push(&[round], 1, 0).unwrap();
            assert!(r.take_into(&mut spare));
            assert_eq!(spare.bytes(), &[round; 8]);
            assert!(r.take_into(&mut spare));
            assert_eq!(spare.bytes(), &[round]);
        }
    }

    #[test]
    fn age_survives_clock_wrap() {
        let mut r = DatagramRing::new(1, 4);
        r.push(b"x", 1, u32::MAX - 5).unwrap();
        let mut d = Datagram::new(4);
        r.take_into(&mut d);
        assert_eq!(d.age_ms(4), 10);
    }
}
