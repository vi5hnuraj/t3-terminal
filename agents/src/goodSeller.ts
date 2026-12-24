export function goodSellerResponse() {
  return {
    format: "csv",
    market: "nyc",
    rows: [
      { borough: "Manhattan", price: 725000 },
      { borough: "Brooklyn", price: 615000 },
      { borough: "Queens", price: 515000 }
    ]
  };
}
