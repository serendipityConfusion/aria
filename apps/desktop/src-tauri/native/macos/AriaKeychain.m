#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <bsm/libbsm.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sysexits.h>
#include <unistd.h>

// A local signing certificate has no Apple team ID. Keychain partitions these
// builds by code hash, so keep this small executable independent of the UI.
// The private socket must have been created by the signed, still-running host.
static BOOL authorizedHost(void) {
    audit_token_t token;
    socklen_t size = sizeof(token);
    if (getsockopt(STDIN_FILENO, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &size) ||
        size != sizeof(token) || audit_token_to_pid(token) != getppid() ||
        audit_token_to_euid(token) != geteuid()) return NO;

    NSDictionary *attributes = @{
        (__bridge NSString *)kSecGuestAttributeAudit: [NSData dataWithBytes:&token length:size]
    };
    NSString *rule = @"identifier \"local.aria.desktop\" and certificate leaf = H\"" ARIA_SIGNER "\"";
    SecRequirementRef requirement = NULL;
    SecCodeRef host = NULL;
    SecStaticCodeRef bundle = NULL;
    BOOL valid = SecRequirementCreateWithString((__bridge CFStringRef)rule, 0, &requirement) == errSecSuccess &&
        SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes, 0, &host) == errSecSuccess &&
        SecCodeCheckValidity(host, 0, requirement) == errSecSuccess &&
        SecCodeCopyStaticCode(host, 0, &bundle) == errSecSuccess &&
        SecStaticCodeCheckValidity(bundle, kSecCSStrictValidate | kSecCSCheckNestedCode, requirement) == errSecSuccess;
    if (bundle) CFRelease(bundle);
    if (host) CFRelease(host);
    if (requirement) CFRelease(requirement);
    return valid;
}

// Exactly one Aria item. Only create on first use, never replace on failure.
static NSData *deviceSeed(void) {
    NSMutableDictionary *query = [@{
        (__bridge NSString *)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge NSString *)kSecAttrService: @"local.aria.desktop",
        (__bridge NSString *)kSecAttrAccount: @"device.ed25519.v1",
        (__bridge NSString *)kSecReturnData: @YES
    } mutableCopy];
    CFTypeRef item = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &item);
    if (status == errSecSuccess) return CFBridgingRelease(item);
    if (status != errSecItemNotFound) return nil;

    NSMutableData *data = [NSMutableData dataWithLength:32];
    if (SecRandomCopyBytes(kSecRandomDefault, data.length, data.mutableBytes) != errSecSuccess) return nil;
    [query removeObjectForKey:(__bridge NSString *)kSecReturnData];
    query[(__bridge NSString *)kSecValueData] = data;
    if (SecItemAdd((__bridge CFDictionaryRef)query, NULL) != errSecSuccess) return nil;
    return data;
}

int main(void) {
    @autoreleasepool {
        if (!authorizedHost()) return EX_NOPERM;
        NSData *data = deviceSeed();
        if (data.length != 32) return EX_UNAVAILABLE;
        return send(STDIN_FILENO, data.bytes, data.length, 0) == 32 ? EX_OK : EX_IOERR;
    }
}
