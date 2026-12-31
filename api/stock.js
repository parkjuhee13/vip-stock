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
        if (rawText) {
          const cleaned = rawText
            .replace(/^```json\s*/i, "")
            .replace(/^```\s*/i, "")
            .replace(/\s*```$/i, "")
            .trim();
          return JSON.parse(cleaned);
        }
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

  // Yahoo Finance에서 실제 전일 종가 및 2023~2025년 연말 종가 조회 (KS/KQ 자동 교차 시도)
  async function fetchYahooPrices(symbol) {
    const cleanSym = (symbol || "").trim();
    if (!cleanSym) return null;

    const candidates = [cleanSym];
    if (/^\d{6}$/.test(cleanSym)) {
      candidates.length = 0;
      candidates.push(`${cleanSym}.KQ`, `${cleanSym}.KS`);
    } else if (cleanSym.endsWith(".KQ")) {
      candidates.push(cleanSym.replace(/\.KQ$/, ".KS"));
    } else if (cleanSym.endsWith(".KS")) {
      candidates.push(cleanSym.replace(/\.KS$/, ".KQ"));
    }

    const hosts = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"];
    let json = null;
    let matchedSymbol = cleanSym;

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

  try {
    // 1단계: 종목명/티커 -> Yahoo Finance 심볼 변환 (사명 변경 종목은 기존 종목코드로 변환)
    const symbolInfo = await callGemini({
      tools: [{ googleSearch: {} }],
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `다음 입력값에 해당하는 상장 기업의 Yahoo Finance 심볼을 Google 검색으로 확인해 JSON으로만 반환하세요.
- 사명이 변경된 기업이라도 KRX 6자리 종목코드가 유지되므로 반드시 해당 종목코드로 반환하세요 (예: LIG아큐버/이노와이어리스 -> "073490.KQ").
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

    // 2단계: Yahoo Finance 실제 주가 조회 + Gemini(Google Search 그라운딩 ON) 기업/재무/분기 분석 병렬 실행
    const systemPrompt = `당신은 유진투자증권 여의도WM센터 VIP 고객용 리서치 애널리스트입니다.
반드시 Google 검색을 활용해 해당 기업의 2023~2025년 실제 확정 재무제표, 2026~2028년 최신 증권사 컨센서스, 그리고 2025~2026년 8개 분기(25.1Q~26.4Q) 실적을 교차 확인한 뒤, 아래 JSON 형식으로만 반환하세요.

[확정치 정확도 및 컨센서스 검색 우선순위 - 매우 중요]
- 국내 주식(.KS / .KQ):
  1) 확정 실적(연간 23~25년, 분기 25.1Q~26.3Q): 반드시 DART(전자공시), 기업 공식 IR 실적발표, 네이버증권 분기실적의 **연결기준 확정치**를 최우선으로 교차 검증하세요.
  2) 추정치(연간 26~28E, 분기 26.4Q(E) 등 미발표 분기): 에프앤가이드(FnGuide), 네이버증권 컨센서스, 한경컨센서스의 최신 증권사 평균 추정치를 사용하세요.
- 미국/해외 주식:
  1) 확정 실적: SEC 10-K/10-Q/8-K, Yahoo Finance Financials, 기업 공식 Earnings Release 확정치를 최우선으로 교차 검증하세요.
  2) 추정치: Yahoo Finance / MarketScreener 애널리스트 평균 컨센서스를 사용하세요.
- **절대 임의로 수치를 지어내지 마세요.** 검색으로 정확한 수치를 확인하기 어려운 분기나 항목은 반드시 "-"로 표시하세요.

[필수 규칙 - 반드시 준수]
1. rows 배열에는 반드시 "23", "24", "25", "26", "27", "28" 총 6개 연도 데이터를 모두 순서대로 포함하세요.
2. "23", "24", "25"는 확정치(isEstimate: false), "26", "27", "28"은 추정치(isEstimate: true)로 작성하세요.
3. ROE, 영업이익률(opm), 부채비율(debt)은 % 기호 없이 숫자만 넣으세요 (예: 84.3).
4. price 값은 27~28년 및 상장 전 연도(23~25년)만 null로 두고, 2026년은 Google 검색으로 확인한 최신 전일 종가(현재가)를 반드시 숫자로 넣으세요.
5. priceEpsNote에는 "주가는 Yahoo Finance 실제 시세(23~25년 연말 종가, 26년 전일 종가) 기준이며, 27~28년 미래 주가는 표시하지 않습니다."라고 작성하세요.
6. 증감(chg)은 전년 대비 EPS 증감률을 "▲35.2%", "▼12.4%", "-" 형식으로 작성하세요.
7. tags 배열에는 해당 기업의 산업·핵심 사업·테마 키워드만 2~3개 넣고, '유진투자증권', '유진VIP리서치', 'VIP', '리서치' 같은 자체 기관명은 절대 포함하지 마세요.
8. quartersUnit에는 분기 실적 표의 공통 단위(예: "단위: 조원", "단위: 억원", "단위: $B")를 짧게 적으세요.
9. quarterlyRows 배열에는 반드시 최근 8개 분기("25.1Q", "25.2Q", "25.3Q", "25.4Q", "26.1Q", "26.2Q", "26.3Q", "26.4Q")를 시간순으로 모두 포함하세요.
   - 이미 실적 발표가 끝난 분기는 확정치(isEstimate: false), 아직 발표 전인 분기는 컨센서스(isEstimate: true)로 표시하세요.
   - revenue(매출액), opIncome(영업이익)은 quartersUnit에 맞춘 숫자 문자열(예: "74.1", "9.1", "-0.4")로 깔끔하게 쓰고, 확인 불가 시 "-"로 적으세요.
   - opm(영업이익률)은 "12.3%" 또는 확인 불가 시 "-"로 적으세요.`;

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
        quartersUnit: { type: "STRING" },
        quarterlyRows: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              quarter: { type: "STRING" },
              revenue: { type: "STRING" },
              opIncome: { type: "STRING" },
              opm: { type: "STRING" },
              isEstimate: { type: "BOOLEAN" },
            },
            required: ["quarter", "revenue", "opIncome", "opm", "isEstimate"],
          },
        },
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
        "quartersUnit",
        "quarterlyRows",
        "rows",
      ],
    };

    let [marketData, parsed] = await Promise.all([
      yahooSymbol ? fetchYahooPrices(yahooSymbol).catch(() => null) : Promise.resolve(null),
      callGemini({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        tools: [{ googleSearch: {} }],
        contents: [
          {
            role: "user",
            parts: [
              {
                text: `종목명 또는 티커: ${query.trim()} (심볼: ${yahooSymbol})
Google 검색으로 1) 2023~2025년 연결 확정 실적과 2026~2028년 최신 증권사 컨센서스, 2) 2025~2026년 8개 분기(25.1Q~26.4Q) 매출액·영업이익·영업이익률을 정확히 교차 검증해 JSON으로 생성해 주세요.
확인되지 않는 분기 수치는 절대 추측하지 말고 "-"로 표시하세요.`,
              },
            ],
          },
        ],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema,
          temperature: 0.1,
        },
      }),
    ]);

    // 1단계 심볼로 Yahoo Finance 조회에 실패했더라도, 2단계 결과의 6자리 종목코드로 재조회
    if (!marketData && parsed?.code) {
      const codeMatch = String(parsed.code).match(/\d{6}/);
      if (codeMatch) {
        marketData = await fetchYahooPrices(codeMatch[0]).catch(() => null);
      }
    }

    // 자체 서비스/리서치 관련 태그 제거
    if (Array.isArray(parsed.tags)) {
      parsed.tags = parsed.tags.filter(
        (t) => typeof t === "string" && !/(유진|vip|리서치)/i.test(t)
      );
    }

    // 실제 Yahoo Finance 주가로 덮어씌우기 + 실패 시 currentPrice 숫자 추출 예비값
    let fallback26Price = null;
    if (parsed.currentPrice) {
      const numMatch = String(parsed.currentPrice).replace(/,/g, "").match(/[\d.]+/);
      if (numMatch) fallback26Price = Number(numMatch[0]);
    }

    if (marketData) {
      if (marketData.symbol) parsed.code = marketData.symbol;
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
          if (marketData) {
            finalPrice = marketData.yearEndPrices?.[yr] ?? null;
          } else {
            finalPrice = row.price > 0 ? row.price : null;
          }
        } else if (yrNum === 26) {
          finalPrice =
            marketData?.lastPrice ??
            (fallback26Price > 0 ? fallback26Price : null) ??
            (row.price > 0 ? row.price : null);
        } else {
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
