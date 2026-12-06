from msched import load_config, Scheduler, Stats, Journal

cfg = load_config("config.ini")
stats = Stats()
journal = Journal("data/msched")
s = Scheduler()
for name in cfg.job_names():
    every = cfg.jobs[name].get("every")
    s.add(name, lambda n=name: (stats.add(n, 1), journal.write("run", job=n)), every=every)
s.run_until(600)
print(cfg.name, "ran", len(s.history), "jobs:", stats.summary())
