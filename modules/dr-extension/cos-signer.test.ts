import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildCompleteMultipartXml,
  extractXmlTag,
  rfc3986Encode,
  signCosRequest,
  verifyCosAuthorization,
} from "./cos-signer.ts";

describe("COS XML Auth v5 签名器（规格 DR-08、DR-12）", () => {
  it("rfc3986Encode 正确转义保留字符与空格", () => {
    expect(rfc3986Encode("a!b'c(d)e*f g")).toBe("a%21b%27c%28d%29e%2Af%20g");
  });

  it("按官方 Auth v5 规范计算确定性签名并支持 verifyCosAuthorization 双向核验", () => {
    const secretId = "AKIDEXAMPLE0000000000000000000000";
    const secretKey = "SECRETKEYEXAMPLE0000000000000000";
    const keyTime = "1700000000;1700000900";
    const method = "PUT";
    const pathname = "/nexus-dr/artifacts/p1/b1/data.tar.gz";
    const query = { uploadId: "up-123", partNumber: "2" };
    const headers = {
      Host: "bucket-1250000000.cos.ap-shanghai.myqcloud.com",
      "X-Cos-Storage-Class": "STANDARD_IA",
      "Content-Length": "8388608",
      "X-Cos-Security-Token": "sts-token-sample",
    };

    const signed = signCosRequest({
      method,
      pathname,
      query,
      headers,
      secretId,
      secretKey,
      keyTime,
    });

    // 手工独立推演官方 COS Auth v5 向量
    const httpParams = "partnumber=2&uploadid=up-123";
    const httpHeaders =
      "content-length=8388608&host=bucket-1250000000.cos.ap-shanghai.myqcloud.com&x-cos-security-token=sts-token-sample&x-cos-storage-class=STANDARD_IA";
    const httpString = `put\n${pathname}\n${httpParams}\n${httpHeaders}\n`;
    const httpHash = createHash("sha1").update(httpString, "utf8").digest("hex");
    const stringToSign = `sha1\n${keyTime}\n${httpHash}\n`;
    const signKey = createHmac("sha1", secretKey).update(keyTime, "utf8").digest("hex");
    const expectedSig = createHmac("sha1", signKey).update(stringToSign, "utf8").digest("hex");

    expect(signed.urlParamList).toBe("partnumber;uploadid");
    expect(signed.headerList).toBe("content-length;host;x-cos-security-token;x-cos-storage-class");
    expect(signed.signature).toBe(expectedSig);
    expect(signed.authorization).toBe(
      `q-sign-algorithm=sha1&q-ak=${secretId}&q-sign-time=${keyTime}&q-key-time=${keyTime}&q-header-list=${signed.headerList}&q-url-param-list=${signed.urlParamList}&q-signature=${expectedSig}`,
    );

    const lowerHeaders = {
      host: headers.Host,
      "x-cos-storage-class": headers["X-Cos-Storage-Class"],
      "content-length": headers["Content-Length"],
      "x-cos-security-token": headers["X-Cos-Security-Token"],
    };
    expect(
      verifyCosAuthorization({
        authorization: signed.authorization,
        method,
        pathname,
        query,
        headers: lowerHeaders,
        secretId,
        secretKey,
      }),
    ).toBe(true);

    // 篡改签名头、密钥或路径均校验失败
    expect(
      verifyCosAuthorization({
        authorization: signed.authorization,
        method,
        pathname,
        query,
        headers: { ...lowerHeaders, "content-length": "9999" },
        secretId,
        secretKey,
      }),
    ).toBe(false);
    expect(
      verifyCosAuthorization({
        authorization: signed.authorization,
        method,
        pathname,
        query,
        headers: lowerHeaders,
        secretId,
        secretKey: "WRONG-SECRET-KEY",
      }),
    ).toBe(false);
    expect(
      verifyCosAuthorization({
        authorization: undefined,
        method,
        pathname,
        query,
        headers: lowerHeaders,
        secretId,
        secretKey,
      }),
    ).toBe(false);
  });

  it("支持无值查询参数 uploads 与自定义端口 Host 签名", () => {
    const signed = signCosRequest({
      method: "POST",
      pathname: "/prefix/key.bin",
      query: { uploads: "" },
      headers: { host: "127.0.0.1:45678", "content-length": "0" },
      secretId: "id-1",
      secretKey: "key-1",
      now: new Date("2026-12-07T00:00:00.000Z"),
    });
    expect(signed.urlParamList).toBe("uploads");
    expect(signed.keyTime).toBe("1796601600;1796602500");
    expect(
      verifyCosAuthorization({
        authorization: signed.authorization,
        method: "POST",
        pathname: "/prefix/key.bin",
        query: { uploads: "" },
        headers: { host: "127.0.0.1:45678", "content-length": "0" },
        secretId: "id-1",
        secretKey: "key-1",
      }),
    ).toBe(true);
  });

  it("构造排序后的 CompleteMultipartUpload XML 并正确解析标签", () => {
    const xml = buildCompleteMultipartXml([
      { partNumber: 2, etag: '"etag-2"' },
      { partNumber: 1, etag: '"etag-1&<>"' },
    ]);
    expect(xml).toBe(
      "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>&quot;etag-1&amp;&lt;&gt;&quot;</ETag></Part><Part><PartNumber>2</PartNumber><ETag>&quot;etag-2&quot;</ETag></Part></CompleteMultipartUpload>",
    );
    expect(
      extractXmlTag(
        "<InitiateMultipartUploadResult><UploadId>u-42</UploadId></InitiateMultipartUploadResult>",
        "UploadId",
      ),
    ).toBe("u-42");
    expect(extractXmlTag("<Error><Code>AccessDenied</Code></Error>", "Code")).toBe("AccessDenied");
    expect(extractXmlTag("<Result><ETag>&quot;abc&quot;</ETag></Result>", "ETag")).toBe('"abc"');
    expect(extractXmlTag("<Result></Result>", "Missing")).toBeUndefined();
  });
});
