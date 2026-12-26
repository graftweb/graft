import Nav from "./nav";
export default function RootLayout({ children }) {
  return (<html><head><script src="/rb-app.js"></script><style>{".tall{height:3000px}"}</style></head><body><Nav />{children}</body></html>);
}
