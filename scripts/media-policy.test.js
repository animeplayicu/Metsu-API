import test from "node:test";
import assert from "node:assert/strict";
import {mediaCachePolicy} from "../proxy/_worker.js";
test("media cache honors explicit expiry, upstream limits and incomplete responses",()=>{
  const policy=(status,control="",query="")=>mediaCachePolicy(86400,new Response(null,{status,headers:{"cache-control":control}}),["https://example.org/a?"+query],1800000000000);
  for(const code of [206,403,404,429,502]) assert.equal(policy(code),"no-store");
  for(const control of ["no-store","private","no-cache","max-age=0"]) assert.equal(policy(200,control),"no-store");
  assert.equal(policy(200,"","exp=1800000000"),"no-store");
  assert.match(policy(200,"","expires=1800000035"),/s-maxage=30$/);
  assert.match(policy(200,"public, max-age=12"),/s-maxage=12$/);
  assert.match(policy(200),/s-maxage=86400$/);
});

test("seven-day edge limit, browser limit, Age and credentials", () => {
  const policy = (headers={}, path="a.ts") => mediaCachePolicy(604800,
    new Response(null,{headers}), ["https://example.org/"+path], Date.now(), 86400);
  assert.equal(policy(), "public, max-age=86400, s-maxage=604800");
  assert.equal(policy({"cache-control":"max-age=100",age:"90"}),"public, max-age=10, s-maxage=10");
  for (const headers of [{"set-cookie":"a=b"},{"cdn-cache-control":"private"},{vary:"Cookie"},{"content-range":"bytes 1-2/3"}])
    assert.equal(policy(headers),"no-store");
  for (const path of ["x.key","x.ts?sig=a","x.ts?token=a","x.ts?exp=invalid"])
    assert.equal(policy({},path),"no-store");
  assert.equal(
    mediaCachePolicy(604800, new Response(null,{headers:{"cache-control":"public"}}),
      ["https://example.org/x.ts?token=abc&exp=1800001800"], 1800000000000, 86400, true),
    "public, max-age=300, s-maxage=900"
  );
  assert.equal(
    mediaCachePolicy(604800, new Response(null), ["https://example.org/x.key?token=abc"], Date.now(), 86400, true),
    "no-store"
  );
});
