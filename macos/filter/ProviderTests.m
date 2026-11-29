#define NOVA_FILTER_TEST
#import "Provider.m"

// Exercise the shipped provider's subscription, revocation, and cleanup on the Mac SDK.
// OS flow delivery and kernel enforcement require the separately signed installation.
@interface TestFlow : NSObject
@property(strong) NSUUID *identifier;
@property(strong) NWHostEndpoint *remoteEndpoint;
@end
@implementation TestFlow
@end
@interface TestPeer : NSObject
@property uid_t effectiveUserIdentifier;
@end
@implementation TestPeer
@end

static NOVATrackedFlow *tracked(NSUInteger family, uid_t uid, NSString *address) {
    TestFlow *flow = [TestFlow new];
    flow.identifier = NSUUID.UUID;
    flow.remoteEndpoint = [NWHostEndpoint endpointWithHostname:address port:@"8443"];
    NOVATrackedFlow *f = [NOVATrackedFlow new];
    f.family = family; f.uid = uid; f.flow = (id)flow;
    return f;
}
static BOOL publish(NOVAFlowGate *p, TestPeer *peer, unsigned mask, double expires) {
    __block BOOL accepted = NO;
    [p applyMask:mask proxyHost:@"127.0.0.1" port:8443 deadline:expires peer:(id)peer
            reply:^(BOOL ok){ accepted = ok; }];
    return accepted;
}
int main(void) { @autoreleasepool {
    NOVAFlowGate *p = [NOVAFlowGate new];
    NSMutableArray *dropped = [NSMutableArray array];
    p.onDrop = ^(NEFilterSocketFlow *f){ [dropped addObject:f.identifier]; };
    NSMutableDictionary *flows = [p valueForKey:@"flows"];
    TestPeer *owner = [TestPeer new]; owner.effectiveUserIdentifier = 501;
    TestPeer *other = [TestPeer new]; other.effectiveUserIdentifier = 502;
    NOVATrackedFlow *claude = tracked(1,501,@"127.0.0.1"), *codex = tracked(2,501,@"127.0.0.1");
    [p beginTracking:claude];
    NSCAssert(flows.count == 0, @"no lease on startup");
    NSCAssert(publish(p,other,3,NOVAClock()+1), @"other user may get separate lease");
    [p beginTracking:claude];
    NSCAssert(flows.count == 0, @"other user's grant cannot open this flow");
    NSCAssert(publish(p,owner,3,NOVAClock()+1), @"valid grant");
    [p beginTracking:tracked(1,501,@"192.0.2.9")];
    NSCAssert(flows.count == 0, @"direct bypass must be blocked even when proxy healthy");
    [p beginTracking:claude]; [p beginTracking:codex];
    NSCAssert(flows.count == 2, @"both open and continuously tracked");
    publish(p,owner,2,NOVAClock()+1);
    NSCAssert(flows.count == 1 && [dropped containsObject:claude.flow.identifier], @"revoke active Claude flow only");
    publish(p,owner,0,NOVAClock()+1);
    NSCAssert(!flows.count && [dropped containsObject:codex.flow.identifier], @"proxy offline revokes active Codex flow");
    publish(p,owner,3,NOVAClock()+0.05);
    NOVATrackedFlow *retry = tracked(1,501,@"127.0.0.1");
    [p beginTracking:retry];
    NSCAssert(flows.count == 1 && !flows[claude.flow.identifier], @"reconnect gets a new flow");
    [NSThread sleepForTimeInterval:0.08]; [p revokeExpired];
    NSCAssert(!flows.count && [dropped containsObject:retry.flow.identifier], @"expired host lease revokes idle flow");
    NSCAssert(!publish(p,owner,3,NOVAClock()-1), @"late grants rejected");
    NSCAssert(NOVAFamily(@"Q6L2SF6YDW",@"com.anthropic.claudefordesktop.helper") == NOVAClaude &&
        NOVAFamily(@"2DC432GLL2",@"codex") == NOVACodex && NOVAFamily(@"other",@"codex") == 0, @"signer and family");
    puts("PASS: per-user lease, families, direct bypass, established flow revocation, recovery and expiry");
} return 0; }

