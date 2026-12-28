  // ---------------------------------------------------------------- haptics
  const HAPTIC_PULSES = new Map([
    ["impact-light", 10],
    ["impact-medium", 20],
    ["impact-heavy", 35],
    ["impact-rigid", 15],
    ["impact-soft", 25],
    ["selection", 8],
    ["notification-success", [15, 60, 25]],
    ["notification-warning", [30, 80, 30]],
    ["notification-error", [35, 50, 35, 50, 45]],
  ]);
  const HAPTIC_COOLDOWN_MS = 50;
  let pulsesQuietUntil = Number.NEGATIVE_INFINITY;

  function vibrate(pulse) {
    if (typeof navigator?.vibrate !== "function") return;
    if (navigator.userActivation?.hasBeenActive === false) return;
    const now = performance.now();
    if (now < pulsesQuietUntil) return;
    const length = [pulse].flat().reduce((total, ms) => total + ms, 0);
    pulsesQuietUntil = now + length + HAPTIC_COOLDOWN_MS;
    navigator.vibrate(pulse);
  }

  function playHaptic(haptic) {
    const pulse = HAPTIC_PULSES.get(haptic);
    if (pulse === undefined || !context) return;
    try {
      if (context.nativeHaptics === true)
        port?.postMessage({ type: "maypop:haptics", haptic });
      else vibrate(pulse);
    } catch {}
  }

  const haptics = Object.freeze({
    impact(style = "medium") {
      if (typeof style === "string") playHaptic(`impact-${style}`);
    },
    selection() {
      playHaptic("selection");
    },
    notification(type) {
      if (typeof type === "string") playHaptic(`notification-${type}`);
    },
  });

