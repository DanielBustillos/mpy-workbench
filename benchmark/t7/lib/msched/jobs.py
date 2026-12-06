import heapq
import itertools
from dataclasses import dataclass, field
from enum import Enum
from typing import Callable, List, Optional


class State(Enum):
    WAITING = "waiting"
    DONE = "done"
    FAILED = "failed"


@dataclass(order=True)
class Job:
    due: int
    seq: int
    name: str = field(compare=False)
    func: Callable = field(compare=False, repr=False)
    every: Optional[int] = field(default=None, compare=False)
    runs: int = field(default=0, compare=False)
    state: State = field(default=State.WAITING, compare=False)


class Scheduler:
    def __init__(self, clock=None):
        self._heap: List[Job] = []
        self._seq = itertools.count()
        self.now = 0
        self.history = []

    def add(self, name, func, at=0, every=None) -> Job:
        job = Job(self.now + at, next(self._seq), name, func, every)
        heapq.heappush(self._heap, job)
        return job

    def pending(self):
        return [j.name for j in sorted(self._heap)]

    def run_until(self, t):
        while self._heap and self._heap[0].due <= t:
            job = heapq.heappop(self._heap)
            self.now = job.due
            try:
                job.func()
                job.state = State.DONE
            except Exception as e:
                job.state = State.FAILED
                self.history.append((self.now, job.name, f"{type(e).__name__}: {e}"))
            else:
                self.history.append((self.now, job.name, "ok"))
            job.runs += 1
            if job.every and job.state is State.DONE:
                job.due += job.every
                job.seq = next(self._seq)
                job.state = State.WAITING
                heapq.heappush(self._heap, job)
        self.now = t
        return self.history
