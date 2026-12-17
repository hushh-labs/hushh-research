// Exact issuer mappings to artwork already shipped with the app. Share classes use the same mark.
const localCompanyMarks = new Map([
  ["AAPL", "/brand/email-domains/apple.png"],
  ["ACN", "/brand/email-domains/accenture.png"],
  ["ADBE", "/brand/email-domains/adobe.png"],
  ["AMD", "/brand/email-domains/amd.png"],
  ["AMZN", "/brand/email-domains/amazon.png"],
  ["ABNB", "/brand/email-domains/airbnb.png"],
  ["BKNG", "/brand/email-domains/booking.png"],
  ["CRM", "/brand/email-domains/salesforce.png"],
  ["CSCO", "/brand/email-domains/cisco.png"],
  ["DBX", "/brand/email-domains/dropbox.png"],
  ["DELL", "/brand/email-domains/dell.png"],
  ["ET", "/brand/holdings/energy-transfer.png"],
  ["GOOG", "/brand/email-domains/google.png"],
  ["GOOGL", "/brand/email-domains/google.png"],
  ["GTLB", "/brand/email-domains/gitlab.png"],
  ["HPQ", "/brand/email-domains/hp.png"],
  ["IBM", "/brand/email-domains/ibm.png"],
  ["INFY", "/brand/email-domains/infosys.png"],
  ["INTC", "/brand/email-domains/intel.png"],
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
  ["SAP", "/brand/email-domains/sap.png"],
  ["SONY", "/brand/email-domains/sony.png"],
  ["SPOT", "/brand/email-domains/spotify.png"],
  ["SPY", "/brand/holdings/spdr.svg"],
  ["TEAM", "/brand/email-domains/atlassian.png"],
  ["TSLA", "/brand/email-domains/tesla.png"],
  ["UBER", "/brand/email-domains/uber.png"],
  ["V", "/brand/email-domains/visa.png"],
  ["WDAY", "/brand/email-domains/workday.png"],
  ["WIT", "/brand/email-domains/wipro.png"],
  ["ZM", "/brand/email-domains/zoom.png"],
]);

/** Some statements report all values in one currency. A matching local issuer needs no exchange lookup. */
export function matchesLocalCompanyMark(symbol: string, name: string): boolean {
  const path = localCompanyMarks.get(symbol);
  if (!path) return false;
  const issuer = path.slice(path.lastIndexOf("/") + 1, -4).replaceAll("-", " ");
  const company = ` ${String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  return company.includes(` ${issuer} `) || (issuer === "google" && company.includes(" alphabet "));
}

export function localCompanyMark(symbol: string): string | undefined {
  return localCompanyMarks.get(symbol);
}
