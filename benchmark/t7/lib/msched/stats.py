import statistics
from collections import deque, Counter
from functools import lru_cache


class Stats:
    def __init__(self, window=5):
        self.window = deque(maxlen=window)
        self.count = Counter()

    def add(self, name, value):
        self.window.append(value)
        self.count[name] += 1

    def summary(self):
        w = list(self.window)
        return {
            "n": len(w),
            "min": min(w),
            "max": max(w),
            "mean": round(statistics.mean(w), 2),
            "median": statistics.median(w),
            "top": self.count.most_common(1)[0][0],
        }


@lru_cache(maxsize=32)
def fib(n):
    return n if n < 2 else fib(n - 1) + fib(n - 2)
