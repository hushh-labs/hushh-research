// Exact issuer mappings to artwork already shipped with the app. Share classes use the same mark.
const localCompanyMarks = new Map([
  ["AAPL", "/brand/email-domains/apple.png"],
  ["ACN", "/brand/email-domains/accenture.png"],
  ["ADBE", "/brand/email-domains/adobe.png"],
  ["AMD", "/brand/email-domains/amd.png"],
  ["AMZN", "/brand/email-domains/amazon.png"],
  ["ABNB", "/brand/email-domains/airbnb.png"],
  ["AXP", "/brand/cards/amex.svg"],
  ["BKNG", "/brand/email-domains/booking.png"],
  ["CRM", "/brand/email-domains/salesforce.png"],
  ["CSCO", "/brand/email-domains/cisco.png"],
  ["DBX", "/brand/email-domains/dropbox.png"],
  ["DELL", "/brand/email-domains/dell.png"],
  ["DFS", "/brand/cards/discover.svg"],
  ["ET", "/brand/holdings/energy-transfer.png"],
  ["GOOG", "/brand/email-domains/google.png"],
  ["GOOGL", "/brand/email-domains/google.png"],
  ["GTLB", "/brand/email-domains/gitlab.png"],
  ["HPQ", "/brand/email-domains/hp.png"],
  ["IBM", "/brand/email-domains/ibm.png"],
  ["INFY", "/brand/email-domains/infosys.png"],
  ["INTC", "/brand/email-domains/intel.png"],
  ["JPM", "/brand/chase-logo.svg"],
  ["M", "/brand/macys-logo.svg"],
  ["MA", "/brand/email-domains/mastercard.png"],
  ["META", "/brand/email-domains/meta.png"],
  ["MSFT", "/brand/email-domains/microsoft.png"],
  ["NET", "/brand/email-domains/cloudflare.png"],
  ["NFLX", "/brand/email-domains/netflix.png"],
  ["NOW", "/brand/email-domains/servicenow.png"],
  ["NVDA", "/brand/email-domains/nvidia.png"],
  ["ORCL", "/brand/email-domains/oracle.png"],
  ["PYPL", "/brand/email-domains/paypal.png"],
  ["QCOM", "/brand/email-domains/qualcomm.png"],
  ["QQQ", "/brand/holdings/qqq.svg"],
  ["QQQM", "/brand/holdings/qqq.svg"],
  ["SAP", "/brand/email-domains/sap.png"],
  ["SONY", "/brand/email-domains/sony.png"],
  ["SPOT", "/brand/email-domains/spotify.png"],
  ["SPY", "/brand/holdings/spdr.svg"],
  ["SSNLF", "/brand/email-domains/samsung.png"],
  ["TEAM", "/brand/email-domains/atlassian.png"],
  ["TSLA", "/brand/email-domains/tesla.png"],
  ["UBER", "/brand/email-domains/uber.png"],
  ["V", "/brand/email-domains/visa.png"],
  ["WDAY", "/brand/email-domains/workday.png"],
  ["WIT", "/brand/email-domains/wipro.png"],
  ["ZM", "/brand/email-domains/zoom.png"],
]);

const ISSUER_ALIASES: Record<string, string[]> = {
  google: ["google", "alphabet"],
  amex: ["amex", "american express"],
  "chase logo": ["chase", "jpmorgan", "jp morgan"],
  "macys logo": ["macys", "macy"],
  qqq: ["qqq", "invesco", "nasdaq"],
  spdr: ["spdr", "s&p 500"],
};

/** Some statements report all values in one currency. A matching local issuer needs no exchange lookup. */
export function matchesLocalCompanyMark(symbol: string, name: string): boolean {
  const path = localCompanyMarks.get(symbol);
  if (!path) return false;
  const filename = path.slice(path.lastIndexOf("/") + 1).replace(/\.(png|svg)$/i, "");
  const issuer = filename.replaceAll("-", " ").toLowerCase();
  const company = ` ${String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  const terms = ISSUER_ALIASES[issuer] ?? [issuer];
  return terms.some((term) => company.includes(` ${term} `));
}

export function localCompanyMark(symbol: string): string | undefined {
  return localCompanyMarks.get(symbol);
}
