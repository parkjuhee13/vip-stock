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

  const systemPrompt = `당신은 유진투자증권 여의도WM센터 VIP 고객용 리서치 애널리스트입니다.
사용자가 입력한 국내 또는 해외 상장 종목에 대해 반드시 아래 JSON 형식으로만 정확하고 균형 잡힌 기업 분석 데이터를 반환하세요.

[필수 규칙 - 반드시 준수]
1. rows 배열에는 반드시 "23", "24", "25", "26", "27", "28" 총 6개 연도 데이터를 모두 빠짐없이 순서대로 포함해야 합니다. (절대 3개만 생성하지 마세요.)
2. "23", "24", "25"는 반드시 확정치(isEstimate: false)로 작성하고, "26", "27", "28"만 컨센서스/추정치(isEstimate: true)로 작성하세요.
3. 각 연도마다 eps, epsDisplay, price, opm, roe, debt 값을 모두 숫자로 채워 넣으세요.
4. 증감(chg)은 전년 대비 EPS 증감률을 "▲35.2%", "▼12.4%", "-" 형식으로 작성하세요.
5. 부문별 매출(sales)은 간결하게(예: "130.1조", "$115.2B", "약 60%") 작성하세요.
6. tags 배열에는 해당 기업의 산업·핵심 사업·테마 키워드만 2~3개 넣으세요. '유진투자증권', '유진VIP리서치', 'VIP', '리서치' 같은 자체 기관명이나 서비스명은 절대 포함하지 마세요.`;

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
            price: { type: "NUMBER" },
            isEstimate: { type: "BOOLEAN" },
            chg: { type: "STRING" },
            opm: { type: "NUMBER" },
            roe: { type: "NUMBER" },
            debt: { type: "NUMBER" },
          },
          required: ["year", "eps", "epsDisplay", "price", "isEstimate", "chg", "opm", "roe", "debt"],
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

  const payload = JSON.stringify({
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [
      {
        role: "user",
        parts: [
          {
            text: `종목명 또는 티커: ${query.trim()}
최신 실적 및 컨센서스 기준으로 한 장 분석 데이터를 생성해 주세요.
중요: rows 배열에는 반드시 2023년("23")부터 2028년("28")까지 총 6개 연도가 모두 들어가야 하며, "23", "24", "25"는 확정치(isEstimate: false), "26", "27", "28"은 추정치(isEstimate: true)입니다.`,
          },
        ],
      },
    ],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema,
      temperature: 0.2,
    },
  });

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey.trim()}`;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  try {
    let lastError = "알 수 없는 오류";

    for (let attempt = 1; attempt <= 3; attempt++) {
      const apiRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
      });

      const data = await apiRes.json();

      if (apiRes.ok && !data.error) {
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (rawText) {
          const parsed = JSON.parse(rawText);

          // 자체 서비스/리서치 관련 태그 제거
          if (Array.isArray(parsed.tags)) {
            parsed.tags = parsed.tags.filter(
              (t) =>
                typeof t === "string" &&
                !/(유진|vip|리서치)/i.test(t)
            );
          }

          // 23, 24, 25년은 확정치(false), 26, 27, 28년은 추정치(true)로 강제 고정
          if (Array.isArray(parsed.rows)) {
            parsed.rows = parsed.rows.map((row) => ({
              ...row,
              isEstimate: Number(row.year) >= 26,
            }));
          }

          return res.status(200).json(parsed);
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
        return res.status(apiRes.status || 500).json({ error: `Gemini API 오류: ${lastError}` });
      }

      await sleep(1500);
    }
  } catch (err) {
    return res.status(500).json({ error: `서버 오류: ${err.message}` });
  }
}
