const LEVELS = { debug: 10, info: 20, quiet: 99 };

export function createLogger(level = 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const ts = () => new Date().toISOString().slice(11, 19);
  return {
    debug: (...args) => threshold <= LEVELS.debug && console.log(`[${ts()}]`, ...args),
    info: (...args) => threshold <= LEVELS.info && console.log(`[${ts()}]`, ...args),
    error: (...args) => console.error(`[${ts()}]`, ...args),
  };
}
