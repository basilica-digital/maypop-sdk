  function standaloneCheckout(mount, catalog, owned, refresh, changed) {
    const key = "maypop:checkout";
    const marker = key + mount;
    const failed = { status: "unavailable", reason: "error" };
    const wait = 1800000;
    let flow = { status: "idle" };
    const watching = new Map();
    const here = () => location.pathname + (location.search || "");

    function saved() {
      try {
        const marked = JSON.parse(sessionStorage.getItem(marker));
        if (marked?.until >= Date.now() && marked.product?.sku) return marked;
      } catch {}
      return null;
    }

    function restoreHash() {
      const hash = saved()?.hash;
      if (
        !/^#\/[a-z][a-z-]{0,31}(?:\/[0-9]{1,12})?$/.test(hash) ||
        saved().path !== here() ||
        location.hash
      )
        return;
      try {
        history.replaceState(history.state, "", here() + hash);
      } catch {}
    }
    restoreHash();

    function watch(product, until, delay = 3000) {
      if (Date.now() + delay > until) return;
      clearTimeout(watching.get(product.id));
      watching.set(
        product.id,
        setTimeout(async () => {
          watching.delete(product.id);
          const skus = await owned().catch(() => null);
          if (skus?.includes(product.sku)) {
            changed(skus);
            return;
          }
          watch(product, until, Math.min(delay * 2, 30000));
        }, delay),
      );
    }

    async function settle(product, hint) {
      const skus = await owned().catch(() => null);
      if (skus) changed(skus);
      if (hint === "cancelled") return { status: "cancelled" };
      if (hint === "unavailable") return failed;
      if (skus?.includes(product.sku)) return { status: "purchased", product };
      watch(product, Date.now() + wait);
      return { status: "pending" };
    }

    function resume() {
      const returned = saved();
      try {
        sessionStorage.removeItem(marker);
      } catch {}
      if (!returned) return;
      flow = { status: "cooldown", until: Date.now() + 3000 };
      void settle(returned.product, "pending");
    }

    function openPopup() {
      if (
        typeof BroadcastChannel !== "function" ||
        /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
        window.matchMedia?.("(pointer: coarse)").matches
      )
        return null;
      let channel = null;
      try {
        channel = new BroadcastChannel(key);
        const popup = window.open("", "_blank", "popup,width=520,height=760");
        if (popup) {
          popup.opener = null;
          return { popup, channel };
        }
      } catch {}
      channel?.close();
      return null;
    }

    function waitForReturn({ popup, channel }, url, product) {
      return new Promise((resolve) => {
        const until = Date.now() + wait;
        let timer = null;
        const finish = (hint) => {
          clearTimeout(timer);
          channel.close();
          resolve(hint);
        };
        channel.onmessage = ({ data }) => {
          if (
            data?.state === url.searchParams.get("state") &&
            data.productId === product.id
          )
            finish(data.status);
        };
        const check = () => {
          if (Date.now() >= until) popup.close();
          if (Date.now() >= until || popup.closed) {
            timer = setTimeout(() => finish("closed"), 500);
            return;
          }
          timer = setTimeout(check, 500);
        };
        popup.location.replace(url.href);
        check();
      });
    }

    async function purchase(requested) {
      if (flow.status === "cooldown" && Date.now() < flow.until)
        return { status: "cancelled" };
      if (flow.status !== "idle" && flow.status !== "cooldown") return failed;
      flow = { status: "starting" };
      const target = openPopup();
      try {
        const list = await catalog();
        if (list.status === "unavailable") return list;
        const found =
          list.products.find((p) => p.id === requested) ??
          list.products.find((p) => p.sku === requested);
        if (!found) return { status: "unavailable", reason: "not_for_sale" };
        const product = { id: found.id, sku: found.sku };
        const response = await fetch(`${mount}/_maypop/checkout/start`, {
          method: "POST",
          credentials: "same-origin",
          redirect: "error",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            productId: product.id,
            returnPath: here(),
            popup: !!target,
          }),
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) return failed;
        const url = new URL((await response.json()).checkoutUrl);
        if (
          url.origin !== location.origin ||
          url.pathname !== `${mount}/_maypop/checkout/open` ||
          !url.searchParams.get("state")
        )
          return failed;
        if (!target) {
          try {
            sessionStorage.setItem(
              marker,
              JSON.stringify({
                product,
                until: Date.now() + wait,
                path: here(),
                hash: location.hash,
              }),
            );
          } catch {}
          flow = { status: "redirecting" };
          location.assign(url.href);
          return { status: "pending" };
        }
        flow = { status: "checkout" };
        const hint = await waitForReturn(target, url, product);
        flow = { status: "returning" };
        await Promise.resolve()
          .then(refresh)
          .catch(() => {});
        const result = await settle(product, hint);
        if (result.status === "cancelled")
          flow = { status: "cooldown", until: Date.now() + 3000 };
        return result;
      } catch {
        return failed;
      } finally {
        if (flow.status === "starting" || flow.status === "checkout") {
          target?.popup.close();
          target?.channel.close();
        }
        if (flow.status !== "cooldown" && flow.status !== "redirecting")
          flow = { status: "idle" };
      }
    }

    return { purchase, resume };
  }

