#import <Foundation/Foundation.h>
#import <Security/Security.h>

// A single authenticated host session owns the lease for its effective UID.
@protocol NOVAFilterPolicy
- (void)applyMask:(unsigned)mask proxyHost:(NSString *)host port:(unsigned)port
    deadline:(double)deadline reply:(void (^)(BOOL accepted))reply;
@end
enum { NOVAClaude = 1, NOVACodex = 2 };
#define NOVA_HOST_ID @"cc.cdkai.nova.guard"
#define NOVA_FILTER_ID @"cc.cdkai.nova.guard.filter"

static inline double NOVAClock(void) { return clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / 1e9; }
static inline BOOL NOVALive(double deadline, double now) {
    return deadline > now && deadline <= now + 2.0;
}
static inline NSUInteger NOVAFamily(NSString *team, NSString *identifier) {
    if ([team isEqual:@"Q6L2SF6YDW"] && ([identifier isEqual:@"com.anthropic.claude-code"] ||
        [identifier isEqual:@"com.anthropic.claudefordesktop"] ||
        [identifier hasPrefix:@"com.anthropic.claudefordesktop."])) return NOVAClaude;
    if ([team isEqual:@"2DC432GLL2"] && ([identifier isEqual:@"codex"] ||
        [identifier isEqual:@"com.openai.codex"] || [identifier hasPrefix:@"com.openai.codex."] ||
        [identifier isEqual:@"com.openai.chat"] || [identifier hasPrefix:@"com.openai.chat."])) return NOVACodex;
    return 0;
}
static inline NSDictionary *NOVASigningInfo(SecCodeRef code) {
    CFDictionaryRef info = NULL;
    if (SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info) != errSecSuccess) return nil;
    return CFBridgingRelease(info);
}
static inline NSString *NOVARequirement(NSString *bundleID) {
    SecCodeRef selfCode = NULL;
    if (SecCodeCopySelf(kSecCSDefaultFlags, &selfCode) != errSecSuccess) return nil;
    NSString *team = NOVASigningInfo(selfCode)[(__bridge NSString *)kSecCodeInfoTeamIdentifier];
    CFRelease(selfCode);
    if (team.length != 10 || [team rangeOfCharacterFromSet:
        [NSCharacterSet alphanumericCharacterSet].invertedSet].location != NSNotFound) return nil;
    return [NSString stringWithFormat:@"anchor apple generic and identifier \"%@\" and certificate leaf[subject.OU] = \"%@\"", bundleID, team];
}

