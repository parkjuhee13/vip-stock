  // Yahoo Finance에서 실제 전일 종가 및 2023~2025년 연말 종가 조회 (KS/KQ 자동 교차 시도)
  async function fetchYahooPrices(symbol) {
    const candidates = [symbol];
    if (symbol.endsWith(".KQ")) candidates.push(symbol.replace(/\.KQ$/, ".KS"));
    else if (symbol.endsWith(".KS")) candidates.push(symbol.replace(/\.KS$/, ".KQ"));

    const hosts = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"];
    let json = null;
    let matchedSymbol = symbol;

    outer: for (const sym of candidates) {
      for (const host of hosts) {
        try {
          const url = `https://${host}/v8/finance/chart/${encodeURIComponent(sym)}?range=5y&interval=1d`;
          const r = await fetch(url, {
            headers: {
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            },
          });
          if (r.ok) {
            const temp = await r.json();
            if (temp?.chart?.result?.[0]) {
              json = temp;
              matchedSymbol = sym;
              break outer;
            }
          }
        } catch (e) {
          // 다음 호스트/심볼 시도
        }
      }
    }

    const result = json?.chart?.result?.[0];
    if (!result) return null;

    const meta = result.meta || {};
    const isKR = matchedSymbol.endsWith(".KS") || matchedSymbol.endsWith(".KQ");
    const currency = meta.currency || (isKR ? "KRW" : "USD");
    const timeZone = isKR ? "Asia/Seoul" : (meta.exchangeTimezoneName || "America/New_York");

    const timestamps = result.timestamp || [];
    const closes = result.indicators?.quote?.[0]?.close || [];

    let fallbackLastClose = null;
    for (let i = closes.length - 1; i >= 0; i--) {
      if (closes[i] !== null && closes[i] !== undefined && !isNaN(closes[i])) {
        fallbackLastClose = closes[i];
        break;
      }
    }
    const rawLastPrice = meta.regularMarketPrice ?? meta.previousClose ?? fallbackLastClose ?? null;
    const lastPrice =
      rawLastPrice !== null
        ? currency === "KRW"
          ? Math.round(rawLastPrice)
          : Number(rawLastPrice.toFixed(2))
        : null;

    const yearFormatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
    });

    const yearEndPrices = {};
    for (let i = 0; i < timestamps.length; i++) {
      const c = closes[i];
      if (c === null || c === undefined || isNaN(c)) continue;
      const d = new Date(timestamps[i] * 1000);
      const yr = yearFormatter.format(d).slice(-2);
      if (yr === "23" || yr === "24" || yr === "25") {
        yearEndPrices[yr] = currency === "KRW" ? Math.round(c) : Number(c.toFixed(2));
      }
    }

    const formattedLastPrice =
      lastPrice !== null
        ? currency === "KRW"
          ? `전일 종가 ${lastPrice.toLocaleString()}원`
          : `전일 종가 $${lastPrice.toFixed(2)}`
        : null;

    return {
      symbol: matchedSymbol,
      currency,
      lastPrice,
      formattedLastPrice,
      yearEndPrices,
    };
  }
