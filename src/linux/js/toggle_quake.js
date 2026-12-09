(function (config, incomingSiblings, refreshRate) {
  /*{{COMMON_KWIN_JS}}*/

  // Compute position along edge based on slide direction and offset.
  // Uses workArea (workspace) for shown position and fixed axis alignment,
  // and fullArea (absolute screen) for the hidden position on the sliding axis.

  // Precise Single-Pass Discovery
  const clients = workspace.windowList ? workspace.windowList() : workspace.clientList();
  const cleanTargetId = normalizeId(config.targetWindowId);
  const safeTargetPid = config.targetPid || 0;

  let target = null;
  let pidMatch = null;
  const siblingsToHide = [];
  const hiddenSiblings = [];

  for (const c of clients) {
    const cId = normalizeId(c.internalId);
    const cPid = c.pid || 0;

    // 1. Identify Target: an exact ID match beats a PID match, which can be
    // another window of the same process.
    if (cleanTargetId !== "" && cId === cleanTargetId) target = c;
    else if (!pidMatch && safeTargetPid > 0 && cPid === safeTargetPid) pidMatch = c;

    // 2. Identify Siblings: visible ones get hidden, hidden ones kept parked.
    if (c !== target) {
      let managedData = null;
      if (cId !== "") managedData = incomingSiblings.find(s => normalizeId(s.id) === cId);

      if (managedData && c.opacity <= 0.01) {
        hiddenSiblings.push({ client: c, dir: managedData.dir });
      } else if (managedData) {
        // Use pre-calculated data from Rust
        const sibCfg = managedData;
        const cArea = workspace.clientArea(KWin.PlacementArea, c);
        let isActuallyVisible = false;

        if (sibCfg.dir === "top") isActuallyVisible = (c.frameGeometry.y + c.frameGeometry.height > cArea.y + 1);
        else if (sibCfg.dir === "bottom") isActuallyVisible = (c.frameGeometry.y < cArea.y + cArea.height - 1);
        else if (sibCfg.dir === "left") isActuallyVisible = (c.frameGeometry.x + c.frameGeometry.width > cArea.x + 1);
        else if (sibCfg.dir === "right") isActuallyVisible = (c.frameGeometry.x < cArea.x + cArea.width - 1);

        if (isActuallyVisible) siblingsToHide.push(c);
      }
    }
  }

  if (!target) target = pidMatch;
  if (!target) return;
  // A PID-matched target may have been collected as a sibling before it won.
  const targetAsSibling = siblingsToHide.indexOf(target);
  if (targetAsSibling !== -1) siblingsToHide.splice(targetAsSibling, 1);

  // Wipe any stale force-blur from a prior interrupted toggle. The show/hide
  // animation re-enables blur for its own duration where appropriate, so this
  // is a safe no-op in the normal flow but a guaranteed escape hatch when a
  // previous script never reached its cleanup branch.
  setForceBlur(target, false);

  // Resolve areas for the target
  const context = resolveAreaContext(target, config.displayMode, config.displayIndex, config.shouldShow);
  const workArea = context.work;
  const fullArea = context.full;

  let startX = target.frameGeometry.x;
  let startY = target.frameGeometry.y;
  let startOpacity = target.opacity;

  let finalWidth = target.frameGeometry.width;
  let finalHeight = target.frameGeometry.height;

  const isHorizontalSlide = (config.slideFrom === "left" || config.slideFrom === "right");
  const expectedPos = computeSlidePosition(config.slideFrom, config.offsetValue, config.offsetIsPercent, config.offsetIsNegative, config.offsetIsCenter, workArea, fullArea, target.frameGeometry.width, target.frameGeometry.height, config.depthValue, config.depthIsPercent, config.depthIsNegative, config.depthIsCenter);
  let offscreenPos, onScreenThreshold;
  if (isHorizontalSlide) {
    offscreenPos = expectedPos.hiddenX;
    onScreenThreshold = config.slideFrom === "left"
      ? workArea.x + 50
      : workArea.x + workArea.width - target.frameGeometry.width - 50;
  } else {
    offscreenPos = expectedPos.hiddenY;
    onScreenThreshold = config.slideFrom === "top"
      ? workArea.y + 50
      : workArea.y + workArea.height - target.frameGeometry.height - 50;
  }

  // On show, the fixed axis must match this monitor's hidden spot exactly — a window
  // parked for another monitor can still fall inside this one's range (stacked layouts).
  const offFixedAxis = config.shouldShow && (isHorizontalSlide
    ? Math.abs(startY - expectedPos.hiddenY) > 2
    : Math.abs(startX - expectedPos.hiddenX) > 2);

  const onWrongMonitor = offFixedAxis || (isHorizontalSlide
    ? (startY < workArea.y - 10) || (startY > workArea.y + workArea.height + 10)
    : (startX < workArea.x - 10) || (startX > workArea.x + workArea.width + 10));

  const needsReposition = onWrongMonitor || (isHorizontalSlide
    ? (config.slideFrom === "left" ? startX < offscreenPos - 50 || startX > onScreenThreshold : startX > offscreenPos + 50 || startX < onScreenThreshold)
    : (config.slideFrom === "top" ? startY < offscreenPos - 50 || startY > onScreenThreshold : startY > offscreenPos + 50 || startY < onScreenThreshold));

  if (needsReposition) {
    const dims = resolveDimensions(config.width, config.isWidthPercent, config.height, config.isHeightPercent, workArea, target);
    finalWidth = dims.width;
    finalHeight = dims.height;
  }

  const slidePos = computeSlidePosition(config.slideFrom, config.offsetValue, config.offsetIsPercent, config.offsetIsNegative, config.offsetIsCenter, workArea, fullArea, finalWidth, finalHeight, config.depthValue, config.depthIsPercent, config.depthIsNegative, config.depthIsCenter);
  if (config.hideTitlebar && config.slideFrom === "top" && target.clientGeometry) {
    const tb = Math.max(0, target.clientGeometry.y - target.frameGeometry.y);
    slidePos.shownY -= tb;
  }
  const finalX = config.shouldShow ? slidePos.shownX : slidePos.hiddenX;
  const finalY = config.shouldShow ? slidePos.shownY : slidePos.hiddenY;

  // Prepare sibling animation data
  const siblingDatas = [];
  const targetTotalDist = Math.sqrt((finalX - startX) ** 2 + (finalY - startY) ** 2);
  let groupMaxDist = targetTotalDist;

  for (const sib of siblingsToHide) {
    const sibCfg = incomingSiblings.find(s => normalizeId(s.id) === normalizeId(sib.internalId)) ||
      incomingSiblings.find(s => s.pid === sib.pid);
    if (!sibCfg) continue;

    const sibContext = resolveAreaContext(sib, "active", 0);
    const sibOffscreen = computeSlidePosition(sibCfg.dir, sibCfg.val, sibCfg.pct, sibCfg.neg, sibCfg.ctr, sibContext.work, sibContext.full, sib.frameGeometry.width, sib.frameGeometry.height, sibCfg.depthVal, sibCfg.depthPct, sibCfg.depthNeg, sibCfg.depthCtr);

    const sDiffX = sibOffscreen.hiddenX - sib.frameGeometry.x;
    const sDiffY = sibOffscreen.hiddenY - sib.frameGeometry.y;
    const sDist = Math.sqrt(sDiffX * sDiffX + sDiffY * sDiffY);
    if (sDist > groupMaxDist) groupMaxDist = sDist;

    siblingDatas.push({
      client: sib,
      startX: sib.frameGeometry.x,
      startY: sib.frameGeometry.y,
      startOpacity: sib.opacity,
      endX: sibOffscreen.hiddenX,
      endY: sibOffscreen.hiddenY,
      dir: sibCfg.dir,
      dist: sDist,
      easing: sibCfg.easing,
      animOp: sibCfg.animOp,
      blurActive: true
    });
  }

  // Calculate scaled durations relative to max distance
  const targetScaledDur = (groupMaxDist > 0) ? Math.min(config.duration, (config.duration * targetTotalDist) / groupMaxDist) : config.duration;

  for (const s of siblingDatas) {
    s.duration = (groupMaxDist > 0) ? Math.min(config.duration, (config.duration * s.dist) / groupMaxDist) : config.duration;
  }

  const connectFocusWatcher = () => {
    if (!config.autoHide || !config.shouldShow || !target) return;
    const tid = normalizeId(target.internalId), tpid = target.pid || 0, tcls = (target.resourceClass || "").toLowerCase();
    const checkSelf = (c) => {
      if (!c) return false;
      const cid = normalizeId(c.internalId), cpid = c.pid || 0, ccls = (c.resourceClass || "").toLowerCase();
      return (cid === tid || (tpid > 0 && cpid === tpid) || ccls === tcls);
    };
    const focusWatcher = function (c) {
      if (!checkSelf(c)) {
        const otherClass = (c && c.resourceClass) ? c.resourceClass : "unknown";
        workspace.windowActivated.disconnect(focusWatcher);
        callDBus("dev.nabaxo.janq", "/dev/nabaxo/janq", "dev.nabaxo.janq", "ToggleApp", config.appName.toString());
      }
    };
    workspace.windowActivated.connect(focusWatcher);
  };

  const keepParked = (win, hiddenX, hiddenY, dir) => {
    const size = win.frameGeometry;
    let park = { x: hiddenX, y: hiddenY };
    // A hidden spot on another monitor (stacked layouts) still shows the app's blur,
    // so park past the edge of the whole desktop. A later show repositions it.
    if (overlapsScreen(hiddenX, hiddenY, size.width, size.height)) {
      park = desktopEdgeSpot(dir, hiddenX, hiddenY, size.width, size.height);
      win.frameGeometry = { x: park.x, y: park.y, width: size.width, height: size.height };
    }
    keepParkedAt(win, park.x, park.y);
  };

  // Plasma 6.8 pulls a focused window that sticks out past the screen edge back on
  // screen, undoing a negative depth_offset or hide_titlebar. Put it back when only
  // the slide axis moved, by no more than the overhang. Lives until the next toggle
  // unloads this script.
  const keepShownAt = (x, y, w, h) => {
    let overhang;
    if (config.slideFrom === "top") overhang = fullArea.y - y;
    else if (config.slideFrom === "bottom") overhang = (y + h) - (fullArea.y + fullArea.height);
    else if (config.slideFrom === "left") overhang = fullArea.x - x;
    else overhang = (x + w) - (fullArea.x + fullArea.width);
    if (overhang <= 0) return;
    target.frameGeometryChanged.connect(() => {
      if (target.move || target.resize) return;
      const g = target.frameGeometry;
      if (Math.abs(g.width - w) > 1 || Math.abs(g.height - h) > 1) return;
      const moved = isHorizontalSlide ? Math.abs(g.x - x) : Math.abs(g.y - y);
      const fixedMoved = isHorizontalSlide ? Math.abs(g.y - y) : Math.abs(g.x - x);
      if (fixedMoved > 1 || moved <= 1 || moved > overhang + 1) return;
      target.frameGeometry = { x: x, y: y, width: w, height: h };
    });
  };

  // Their listeners went away when janq_init_script was unloaded before this toggle.
  for (const h of hiddenSiblings) {
    if (h.client !== target) keepParked(h.client, h.client.frameGeometry.x, h.client.frameGeometry.y, h.dir);
  }

  // Set by focusThenAnimate when it has already focused the window before the slide.
  let preFocused = false;
  const startAnimation = () => {
    if (config.duration > 0) {
      const startTime = Date.now();
      const diffX = finalX - startX;
      const diffY = finalY - startY;

      let firstFrame = true;
      const wasActive = (workspace.activeWindow === target || workspace.activeClient === target);
      let targetBlurActive = true;

      const timer = new QTimer();
      timer.interval = Math.max(1, Math.floor(1000 / refreshRate));
      timer.timeout.connect(() => {
        const now = Date.now();
        const elapsed = now - startTime;

        // Timer runs for the full global duration to ensure all windows finish and the script unloads
        const globalProgress = Math.min(elapsed / config.duration, 1.0);

        // Target's internal progress
        const targetProgress = targetScaledDur > 0 ? Math.min(elapsed / targetScaledDur, 1.0) : 1.0;
        const targetEase = getEasing(targetProgress, config.easingType);

        if (firstFrame) {
          if (config.shouldShow && !preFocused) {
            focusKick(target, false);
          }
          if (config.forcePriority) target.fullScreen = true;
          if (config.shouldShow) target.opacity = config.animateOpacity ? 0.0 : 1.0;
          firstFrame = false;
        }

        // Apply target window transformation
        if (config.shouldShow) {
          target.frameGeometry = { x: startX + diffX * targetEase, y: startY + diffY * targetEase, width: finalWidth, height: finalHeight };
          if (config.animateOpacity) {
            const rawProgress = Math.min(1.0, Math.max(0, globalProgress / (config.showOpacityPoint <= 0 ? 0.0001 : config.showOpacityPoint)));
            const opEase = Math.min(1.0, Math.max(0.0, getEasing(rawProgress, config.easingType)));
            target.opacity = startOpacity + (1.0 - startOpacity) * opEase;
          } else {
            target.opacity = 1.0;
          }
        } else {
          target.frameGeometry = { x: startX + diffX * targetEase, y: startY + diffY * targetEase, width: finalWidth, height: finalHeight };
          if (config.animateOpacity) {
            const denom = 1.0 - config.hideOpacityPoint;
            const rawProgress = Math.min(1.0, Math.max(0, (globalProgress - config.hideOpacityPoint) / (denom <= 0 ? 0.0001 : denom)));
            const opEase = Math.min(1.0, Math.max(0.0, getEasing(rawProgress, config.easingType)));
            target.opacity = startOpacity * (1.0 - opEase);
          } else {
            target.opacity = (globalProgress >= 1.0 ? 0.0 : 1.0);
          }
        }

        // Target Blur Cleanup (Early)
        if (targetProgress >= 1.0 && targetBlurActive) {
          setForceBlur(target, false);
          targetBlurActive = false;
        }

        for (const data of siblingDatas) {
          const sProgress = data.duration > 0 ? Math.min(elapsed / data.duration, 1.0) : 1.0;
          const sEase = getEasing(sProgress, data.easing);

          data.client.frameGeometry = { x: data.startX + (data.endX - data.startX) * sEase, y: data.startY + (data.endY - data.startY) * sEase, width: data.client.frameGeometry.width, height: data.client.frameGeometry.height };

          if (data.animOp) {
            // Sync opacity with sibling's own internal duration
            const sOpProgress = data.duration > 0 ? Math.min(elapsed / data.duration, 1.0) : 1.0;
            // Siblings are ALWAYS being hidden in this script logic
            const denom = 1.0 - config.hideOpacityPoint;
            const rawProgress = Math.min(1.0, Math.max(0, (sOpProgress - config.hideOpacityPoint) / (denom <= 0 ? 0.0001 : denom)));
            const opEase = Math.min(1.0, Math.max(0.0, getEasing(rawProgress, data.easing)));
            data.client.opacity = data.startOpacity * (1.0 - opEase);
          } else {
            data.client.opacity = (globalProgress >= 1.0 ? 0.0 : 1.0);
          }

          // Sibling Blur Cleanup (Early)
          if (sProgress >= 1.0 && data.blurActive) {
            setForceBlur(data.client, false);
            data.blurActive = false;
          }
        }

        if (globalProgress >= 1.0) {
          timer.stop();
          if (config.shouldShow) {
            target.opacity = 1.0;
            target.frameGeometry = { x: finalX, y: finalY, width: finalWidth, height: finalHeight };
            keepShownAt(finalX, finalY, finalWidth, finalHeight);
            focusKick(target, false);
            connectFocusWatcher();
          } else {
            target.opacity = 0.0;
            target.frameGeometry = { x: finalX, y: finalY, width: finalWidth, height: finalHeight };
            target.fullScreen = false;
            target.skipPager = true;
            if (target.skipSwitcher !== undefined) target.skipSwitcher = true;

            const stillActive = (workspace.activeWindow === target || workspace.activeClient === target);
            if (wasActive && stillActive) {
              const stacking = workspace.stackingOrder;
              let targetBehind = null;
              let targetIndex = -1;
              for (let s = 0; s < stacking.length; s++) {
                if (stacking[s] === target) {
                  targetIndex = s;
                  break;
                }
              }
              if (targetIndex > 0) {
                for (let s = targetIndex - 1; s >= 0; s--) {
                  const c = stacking[s];
                  const isOnCurrentDesktop = c.onAllDesktops || (c.desktops && c.desktops.indexOf(workspace.currentDesktop) !== -1);
                  if (c.normalWindow && !c.minimized && c.opacity > 0 && (c.resourceClass || c.resourceName) && isOnCurrentDesktop) {
                    targetBehind = c;
                    break;
                  }
                }
              }

              if (targetBehind) {
                focusKick(targetBehind, false);
              } else if (config.prevWindowId && config.prevWindowId !== "") {
                const allClients = workspace.windowList ? workspace.windowList() : workspace.clientList();
                for (const c of allClients) {
                  if (c.internalId && normalizeId(c.internalId) === normalizeId(config.prevWindowId)) {
                    const isOnCurrentDesktop = c.onAllDesktops || (c.desktops && c.desktops.indexOf(workspace.currentDesktop) !== -1);
                    if (isOnCurrentDesktop && !c.minimized) focusKick(c, false);
                    break;
                  }
                }
              }
            }
            keepParked(target, finalX, finalY, config.slideFrom);
          }
          if (targetBlurActive) setForceBlur(target, false);
          for (const data of siblingDatas) {
            if (data.blurActive) setForceBlur(data.client, false);
            data.client.opacity = 0.0;
            data.client.skipPager = true;
            if (data.client.skipSwitcher !== undefined) data.client.skipSwitcher = true;
            data.client.frameGeometry = { x: data.endX, y: data.endY, width: data.client.frameGeometry.width, height: data.client.frameGeometry.height };
            keepParked(data.client, data.endX, data.endY, data.dir);
          }
          // Removed: KWin.reconfigure() was resetting skipSwitcher on all windows
        }
      });
      setForceBlur(target, true);
      for (const data of siblingDatas) setForceBlur(data.client, true);
      timer.start();
    } else {
      // --- Instant Transition (duration = 0) ---
      if (config.shouldShow) {
        if (config.forcePriority) target.fullScreen = true;
        target.opacity = 1.0;
        target.frameGeometry = { x: finalX, y: finalY, width: finalWidth, height: finalHeight };
        keepShownAt(finalX, finalY, finalWidth, finalHeight);
        focusKick(target, false);
        connectFocusWatcher();
      } else {
        target.opacity = 0.0;
        target.frameGeometry = { x: finalX, y: finalY, width: finalWidth, height: finalHeight };
        target.fullScreen = false;
        target.skipPager = true;
        if (target.skipSwitcher !== undefined) target.skipSwitcher = true;

        if (config.prevWindowId && config.prevWindowId !== "") {
          const allClients = workspace.windowList ? workspace.windowList() : workspace.clientList();
          for (const c of allClients) {
            if (c.internalId && normalizeId(c.internalId) === normalizeId(config.prevWindowId)) {
              const isOnCurrentDesktop = c.onAllDesktops || (c.desktops && c.desktops.indexOf(workspace.currentDesktop) !== -1);
              if (isOnCurrentDesktop && !c.minimized) focusKick(c, false);
              break;
            }
          }
        }
        keepParked(target, finalX, finalY, config.slideFrom);
      }
      for (const data of siblingDatas) {
        data.client.opacity = 0.0;
        data.client.skipPager = true;
        if (data.client.skipSwitcher !== undefined) data.client.skipSwitcher = true;
        data.client.frameGeometry = { x: data.endX, y: data.endY, width: data.client.frameGeometry.width, height: data.client.frameGeometry.height };
        keepParked(data.client, data.endX, data.endY, data.dir);
      }
    }
  };

  // Plasma 6.8+ moves a window back to where it was when a configure (focus change)
  // went out, once the app acks it. Focus while parked; the ack makes KWin pull the
  // parked window on screen, and that geometry change starts the slide.
  const focusThenAnimate = () => {
    const isXdg = String(target).indexOf("XdgToplevelWindow") !== -1;
    if (!config.waitForAck || config.duration <= 0 || !isXdg) {
      startAnimation();
      return;
    }
    // Undoes a pull-back that landed during the reposition delay.
    target.frameGeometry = { x: startX, y: startY, width: finalWidth, height: finalHeight };
    // KWin only moves a window that's off every monitor. Anywhere else no signal would come.
    if (overlapsScreen(startX, startY, finalWidth, finalHeight)) {
      startAnimation();
      return;
    }
    // Some windows never get pulled back (e.g. a running Kate taken over by janq), so
    // the signal never comes. Start anyway after 100ms; measured pull-backs take 1-12ms.
    let started = false;
    const ackFallback = new QTimer();
    ackFallback.interval = 100;
    ackFallback.singleShot = true;
    const onAck = () => {
      if (started) return;
      started = true;
      ackFallback.stop();
      target.frameGeometryChanged.disconnect(onAck);
      target.frameGeometry = { x: startX, y: startY, width: finalWidth, height: finalHeight };
      startAnimation();
    };
    ackFallback.timeout.connect(onAck);
    target.frameGeometryChanged.connect(onAck);
    preFocused = true;
    focusKick(target, false);
    if (!started) ackFallback.start();
  };

  if (config.shouldShow) {
    setQuakeProperties(target, config.keepAbove, config.noBorders, config.skipPager, true, config.forcePriority, config.allDesktops);
    if (needsReposition) {
      target.opacity = 0.0;
      target.fullScreen = false;
      target.frameGeometry = { x: slidePos.hiddenX, y: slidePos.hiddenY, width: finalWidth, height: finalHeight };
      startX = slidePos.hiddenX;
      startY = slidePos.hiddenY;
      const delayTimer = new QTimer();
      delayTimer.interval = 200;
      delayTimer.singleShot = true;
      // An ack during the delay makes Plasma 6.8+ pull the window on screen. Keep the
      // committed size here: requesting another one would send a new configure.
      const holdParked = () => {
        const g = target.frameGeometry;
        if (Math.abs(g.x - startX) > 2 || Math.abs(g.y - startY) > 2) {
          target.frameGeometry = { x: startX, y: startY, width: g.width, height: g.height };
        }
      };
      if (config.waitForAck) target.frameGeometryChanged.connect(holdParked);
      delayTimer.timeout.connect(() => {
        if (config.waitForAck) target.frameGeometryChanged.disconnect(holdParked);
        focusThenAnimate();
      });
      delayTimer.start();
    } else {
      focusThenAnimate();
    }
  } else {
    startAnimation();
  }
}
);
