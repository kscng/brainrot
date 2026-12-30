// One engine thread: the same module on the shared memory, with its own stack. Runs its share of every parallel step.
onmessage = async ({ data: w }) => {
  const e = (await WebAssembly.instantiate(w.mod, { env: {
    memory: w.memory, now: () => performance.now() / 1000,
    parallel_for: () => { throw new Error('nested parallel step'); },
  } })).exports;
  e.__stack_pointer.value = w.top; e.__wasm_init_tls(w.tls);
  const ctl = w.ctl;
  let seen = 0;
  postMessage('up');
  for (;;) {
    for (let k = 0; Atomics.load(ctl, 0) === seen; k++) if (k > w.spin) Atomics.wait(ctl, 0, seen);
    seen = Atomics.load(ctl, 0);
    const n = ctl[1], task = ctl[4], ctx = ctl[5];
    for (;;) { const i = Atomics.add(ctl, 2, 1); if (i >= n) break; e.tinyasr_web_task(task, ctx, i); }
    Atomics.add(ctl, 3, 1); Atomics.notify(ctl, 3);
  }
};
