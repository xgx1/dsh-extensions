// Fake Rust core used by tests/host.test.mjs: echoes args/env, logs a line, traps SIGTERM.
process.stdout.write('fake-core ready args=' + JSON.stringify(process.argv.slice(2)) + ' node=' + (process.env.AUTO_ROUTER_NODE ? 'set' : 'unset') + '\n')
process.stderr.write('fake-core stderr line\n')
process.on('SIGTERM', () => { process.stdout.write('fake-core got SIGTERM\n'); process.exit(0) })
if (process.env.FAKE_CORE_EXIT_IMMEDIATELY === '1') process.exit(3)
setInterval(() => {}, 1000)
