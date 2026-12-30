export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const { query } = req.body || {};
  if (!query || !query.trim()) {
    return res.status(400).json({ error: "종목명 또는 티커를 입력해 주세요." });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "서버에 GEMINI_API_KEY가 설정되지 않았습니다." });
  }

  const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey.trim()}`;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function callGemini(payload) {
    let lastError = "알 수 없는 오류";
    for (let attempt = 1; attempt <= 3; attempt++) {
      const apiRes = await fetch(geminiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await apiRes.json();

      if (apiRes.ok && !data.error) {
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (rawText) return JSON.parse(rawText);
        lastError = `응답 데이터 없음 (${data?.candidates?.[0]?.finishReason || "unknown"})`;
      } else {
        lastError = data?.error?.message || `HTTP ${apiRes.status} 오류`;
      }

      const isTemporary =
        apiRes.status === 503 ||
        apiRes.status === 429 ||
        lastError.toLowerCase().includes("high demand") ||
        lastError.toLowerCase().includes("temporary");

      if (!isTemporary || attempt === 3) {
        throw new Error(`Gemini API 오류: ${lastError}`);
      }
      await sleep(1500);
    }
  }

  // Yahoo Finance에서 실제 전일 종가 및 2023~2025년 연말 종가 조회 (일봉 + 거래소 현지 시간 기준)
  async function fetchYahooPrices(symbol) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5y&interval=1d`;
    const r = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    if (!r.ok) return null;

    const json = await r.json();
    const result = json?.chart?.result?.[0];
    if (!result) return null;

    const meta = result.meta || {};
    const isKR = symbol.endsWith(".KS") || symbol.endsWith(".KQ");
    const currency = meta.currency || (isKR ? "KRW" : "USD");
    const timeZone = isKR ? "Asia/Seoul" : (meta.exchangeTimezoneName || "America/New_York");
    const lastPrice = meta.regularMarketPrice ?? meta.previousClose ?? null;

    const timestamps = result.timestamp || [];
    const closes = result.indicators?.quote?.[0]?.close || [];

    const yearFormatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
    });

    const yearEndPrices = {};
    for (let i = 0; i < timestamps.length; i++) {
      const c = closes[i];
      if (c === null || c === undefined || isNaN(c)) continue;
      const d = new Date(timestamps[i] * 1000);
      const yr = yearFormatter.format(d).slice(-2); // 거래소 현지 시간 기준 "23", "24", "25"
      if (yr === "23" || yr === "24" || yr === "25") {
        // 일봉이 시간순으로 들어오므로 마지막에 덮어씌워지는 값이 해당 연도 최종 거래일 종가
        yearEndPrices[yr] = currency === "KRW" ? Math.round(c) : Number(c.toFixed(2));
      }
    }

    const formattedLastPrice =
      lastPrice !== null
        ? currency === "KRW"
          ? `전일 종가 ${Math.round(lastPrice).toLocaleString()}원`
          : `전일 종가 $${Number(lastPrice).toFixed(2)}`
        : null;

    return {
      currency,
      lastPrice: lastPrice !== null ? (currency === "KRW" ? Math.round(lastPrice) : Number(lastPrice.toFixed(2))) : null,
      formattedLastPrice,
      yearEndPrices,
    };
  }

  try {
    // 1단계: 종목명/티커 -> Yahoo Finance 심볼 변환
    const symbolInfo = await callGemini({
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `다음 입력값에 해당하는 상장 기업의 Yahoo Finance 심볼을 JSON으로만 반환하세요.
- 국내 코스피 종목은 뒤에 ".KS" (예: 삼성전자 -> "005930.KS", SK하이닉스 -> "000660.KS")
- 국내 코스닥 종목은 뒤에 ".KQ" (예: 알테오젠 -> "196170.KQ")
- 미국/해외 종목은 티커 그대로 (예: 일라이릴리 -> "LLY", 엔비디아 -> "NVDA")
입력값: ${query.trim()}`,
            },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: {
            yahooSymbol: { type: "STRING" },
          },
          required: ["yahooSymbol"],
        },
        temperature: 0,
      },
    });

    const yahooSymbol = (symbolInfo?.yahooSymbol || "").trim();

    // 2단계: Yahoo Finance 실제 주가 조회 + Gemini 기업 분석 병렬 실행
    const systemPrompt = `당신은 유진투자증권 여의도WM센터 VIP 고객용 리서치 애널리스트입니다.
사용자가 입력한 국내 또는 해외 상장 종목에 대해 반드시 아래 JSON 형식으로만 정확하고 균형 잡힌 기업 분석 데이터를 반환하세요.

[필수 규칙 - 반드시 준수]
1. rows 배열에는 반드시 "23", "24", "25", "26", "27", "28" 총 6개 연도 데이터를 모두 순서대로 포함하세요.
2. "23", "24", "25"는 확정치(isEstimate: false), "26", "27", "28"은 컨센서스/추정치(isEstimate: true)로 작성하세요.
3. price 값은 서버에서 실제 시장 주가로 덮어씌우므로, 27~28년은 null로 두세요.
4. priceEpsNote에는 "주가는 Yahoo Finance 실제 시세(23~25년 연말 종가, 26년 전일 종가) 기준이며, 27~28년 미래 주가는 표시하지 않습니다."라고 작성하세요.
5. 증감(chg)은 전년 대비 EPS 증감률을 "▲35.2%", "▼12.4%", "-" 형식으로 작성하세요.
6. tags 배열에는 해당 기업의 산업·핵심 사업·테마 키워드만 2~3개 넣고, '유진투자증권', '유진VIP리서치', 'VIP', '리서치' 같은 자체 기관명은 절대 포함하지 마세요.`;

    const responseSchema = {
      type: "OBJECT",
      properties: {
        name: { type: "STRING" },
        code: { type: "STRING" },
        currency: { type: "STRING" },
        currentPrice: { type: "STRING" },
        tags: { type: "ARRAY", items: { type: "STRING" } },
        summary: { type: "STRING" },
        segmentsNote: { type: "STRING" },
        segments: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              dept: { type: "STRING" },
              desc: { type: "STRING" },
              sales: { type: "STRING" },
            },
            required: ["dept", "desc", "sales"],
          },
        },
        bullets: { type: "ARRAY", items: { type: "STRING" } },
        priceEpsNote: { type: "STRING" },
        quarterlyTitle: { type: "STRING" },
        quarterlySummary: { type: "STRING" },
        rows: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              year: { type: "STRING" },
              eps: { type: "NUMBER" },
              epsDisplay: { type: "STRING" },
              price: { type: "NUMBER", nullable: true },
              isEstimate: { type: "BOOLEAN" },
              chg: { type: "STRING" },
              opm: { type: "NUMBER" },
              roe: { type: "NUMBER" },
              debt: { type: "NUMBER" },
            },
            required: ["year", "eps", "epsDisplay", "isEstimate", "chg", "opm", "roe", "debt"],
          },
        },
        footnote: { type: "STRING" },
      },
      required: [
        "name",
        "code",
        "currency",
        "currentPrice",
        "tags",
        "summary",
        "segments",
        "bullets",
        "quarterlySummary",
        "rows",
      ],
    };

    const [marketData, parsed] = await Promise.all([
      yahooSymbol ? fetchYahooPrices(yahooSymbol).catch(() => null) : Promise.resolve(null),
      callGemini({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [
          {
            role: "user",
            parts: [
              {
                text: `종목명 또는 티커: ${query.trim()} (심볼: ${yahooSymbol})
최신 실적 및 컨센서스 기준으로 한 장 분석 데이터를 생성해 주세요.
중요: 23~25년은 확정치(isEstimate: false), 26~28년은 추정치(isEstimate: true)로 작성하세요.`,
              },
            ],
          },
        ],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema,
          temperature: 0.2,
        },
      }),
    ]);

    // 자체 서비스/리서치 관련 태그 제거
    if (Array.isArray(parsed.tags)) {
      parsed.tags = parsed.tags.filter(
        (t) => typeof t === "string" && !/(유진|vip|리서치)/i.test(t)
      );
    }

    // 실제 Yahoo Finance 주가로 덮어씌우기
    if (marketData) {
      parsed.currency = marketData.currency;
      if (marketData.formattedLastPrice) {
        parsed.currentPrice = marketData.formattedLastPrice;
      }
      parsed.priceEpsNote =
        "주가는 Yahoo Finance 실제 시세(23~25년 연말 종가, 26년 전일 종가) 기준이며, 27~28년 미래 주가는 표시하지 않습니다.";
    }

    if (Array.isArray(parsed.rows)) {
      parsed.rows = parsed.rows.map((row) => {
        const yr = String(row.year).slice(-2);
        const yrNum = Number(yr);
        const isEst = yrNum >= 26;
        let finalPrice = null;

        if (yrNum <= 25) {
          // 23~25년: 연말 마지막 거래일 종가
          if (marketData?.yearEndPrices?.[yr] !== undefined) {
            finalPrice = marketData.yearEndPrices[yr];
          } else {
            finalPrice = row.price > 0 ? row.price : null;
          }
        } else if (yrNum === 26) {
          // 26년: 전일 종가로 실시간 업데이트
          finalPrice = marketData?.lastPrice ?? null;
        } else {
          // 27~28년: 미래 주가는 null로 비워둠
          finalPrice = null;
        }

        return {
          ...row,
          year: yr,
          isEstimate: isEst,
          price: finalPrice,
        };
      });
    }

    return res.status(200).json(parsed);
  } catch (err) {
    return res.status(500).json({ error: err.message || "서버 오류" });
  }
}
