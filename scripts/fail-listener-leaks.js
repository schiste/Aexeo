// Preload in test processes, including Vitest forks. A single listener is
// owned by this process, independent of how many suites share it.
function failOnListenerLeak(warning) {
  if (warning.name === "MaxListenersExceededWarning") throw warning;
}

process.on("warning", failOnListenerLeak);
process.once("exit", () => process.off("warning", failOnListenerLeak));
