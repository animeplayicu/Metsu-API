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
