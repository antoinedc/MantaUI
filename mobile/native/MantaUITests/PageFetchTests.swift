import XCTest
@testable import MantaUI

private let pageID = String(repeating: "c3", count: 32)

private final class PageStub: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var status = 200
    nonisolated(unsafe) static var headers: [String: String] = [:]
    nonisolated(unsafe) static var requests: [URLRequest] = []

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.requests.append(request)
        let response = HTTPURLResponse(url: request.url!, statusCode: Self.status, httpVersion: nil, headerFields: Self.headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("<p>hi</p>".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

/// The page's bytes: fetched by the app, signed in, from the paired address.
final class PageFetchTests: XCTestCase {
    private func client() -> MantaAPIClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [PageStub.self]
        return MantaAPIClient(serverURL: URL(string: "https://paired.example")!,
                              tokenProvider: { "secret" }, session: URLSession(configuration: config))
    }

    override func setUp() {
        PageStub.status = 200
        PageStub.headers = ["Content-Security-Policy": "sandbox allow-scripts; default-src 'none'"]
        PageStub.requests = []
    }

    func testThePageIsAskedForSignedInWithNoTokenInTheAddressAndNoCookies() async throws {
        let page = try await client().pageDocument(id: pageID)
        XCTAssertEqual(page.csp, "sandbox allow-scripts; default-src 'none'")
        let request = try XCTUnwrap(PageStub.requests.first)
        XCTAssertEqual(request.url?.absoluteString, "https://paired.example/artifact-pages/\(pageID)")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer secret")
        XCTAssertFalse(request.httpShouldHandleCookies)
        XCTAssertFalse(String(decoding: page.html, as: UTF8.self).contains("secret"))
    }

    func testAPageWithoutItsSandboxIsNotShown() async {
        PageStub.headers = [:]
        do {
            _ = try await client().pageDocument(id: pageID)
            XCTFail("shown without a policy")
        } catch {
            XCTAssertEqual(error as? MantaError, .server("it arrived without its protection"))
        }
    }

    func testAMissingPageIsGone() async {
        PageStub.status = 404
        do {
            _ = try await client().pageDocument(id: pageID)
            XCTFail("found")
        } catch {
            XCTAssertTrue(error is PageGone)
        }
    }
}
