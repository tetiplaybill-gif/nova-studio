#import <NetworkExtension/NetworkExtension.h>
#import <bsm/libbsm.h>
#import <arpa/inet.h>
#import <libproc.h>
#import "Policy.h"

@interface NOVALease : NSObject
@property unsigned mask, port;
@property double deadline;
@property(copy) NSString *host;
@property(strong) NSXPCConnection *owner;
@end
@implementation NOVALease
@end
@interface NOVATrackedFlow : NSObject
@property(strong) NEFilterSocketFlow *flow;
@property uid_t uid;
@property NSUInteger family;
@end
@implementation NOVATrackedFlow
@end

@interface NOVAFlowGate : NSObject <NSXPCListenerDelegate, NOVAFilterPolicy>
@property(copy) void (^onDrop)(NEFilterSocketFlow *);
@end
@implementation NOVAFlowGate {
    NSMutableDictionary<NSNumber *, NOVALease *> *_leases;
    NSMutableDictionary<NSUUID *, NOVATrackedFlow *> *_flows;
    BOOL _running;
}
- (instancetype)init {
    if ((self = [super init])) {
        _flows = [NSMutableDictionary dictionary];
        _leases = [NSMutableDictionary dictionary];
        _running = YES;
    }
    return self;
}
- (void)stop {
    @synchronized(self) { _running = NO; [_leases removeAllObjects]; }
    [self revokeExpired];
}
- (BOOL)permits:(NOVATrackedFlow *)tracked {
    NOVALease *lease = _leases[@(tracked.uid)];
    if (!lease || !(lease.mask & tracked.family) || !NOVALive(lease.deadline, NOVAClock())) return NO;
    if (!lease.host.length) return NO;
    NWHostEndpoint *endpoint = (id)tracked.flow.remoteEndpoint;
    if (![endpoint isKindOfClass:NWHostEndpoint.class] || endpoint.port.intValue != lease.port) return NO;
    NSString *address = endpoint.hostname;
    if ([address hasPrefix:@"::ffff:"]) address = [address substringFromIndex:7];
    struct in6_addr a6, b6;
    return [address isEqual:lease.host] || (inet_pton(AF_INET6,address.UTF8String,&a6)==1 &&
        inet_pton(AF_INET6,lease.host.UTF8String,&b6)==1 && !memcmp(&a6,&b6,sizeof(a6)));
}

// Detach before issuing any OS callbacks. A new grant cannot resurrect a revoked flow.
- (void)revokeExpired {
    NSMutableArray *drops = [NSMutableArray array];
    @synchronized (self) {
        for (NSUUID *key in _flows.allKeys) {
            NOVATrackedFlow *f = _flows[key];
            if (![self permits:f]) { [drops addObject:f.flow]; [_flows removeObjectForKey:key]; }
        }
    }
    for (NEFilterSocketFlow *f in drops)
        self.onDrop(f);
}
- (void)applyMask:(unsigned)mask proxyHost:(NSString *)host port:(unsigned)port
    deadline:(double)deadline reply:(void (^)(BOOL))reply {
    [self applyMask:mask proxyHost:host port:port deadline:deadline peer:NSXPCConnection.currentConnection reply:reply];
}
- (void)applyMask:(unsigned)mask proxyHost:(NSString *)host port:(unsigned)port
    deadline:(double)deadline peer:(NSXPCConnection *)peer reply:(void (^)(BOOL))reply {
    NSNumber *uid = @(peer.effectiveUserIdentifier);
    [self revokeExpired];
    BOOL ok = NO;
    @synchronized (self) {
        NOVALease *lease = _leases[uid];
        if (_running && peer && (!lease || !lease.owner || (lease.owner != peer && !NOVALive(lease.deadline, NOVAClock())))) {
            lease = [NOVALease new];
            lease.owner = peer;
            _leases[uid] = lease;
        }
        if (_running && peer && lease.owner == peer) {
            BOOL valid = NOVALive(deadline, NOVAClock()) && mask <= 3 && host.length <= INET6_ADDRSTRLEN &&
                ((host.length && port && port <= 65535) || (!host.length && !port));
            lease.mask = valid ? mask : 0;
            lease.deadline = valid ? deadline : 0;
            lease.host = host;
            lease.port = port;
            ok = valid;
        }
    }
    [self revokeExpired];
    reply(ok);
}
- (BOOL)listener:(NSXPCListener *)listener shouldAcceptNewConnection:(NSXPCConnection *)peer {
    NSString *requirement = NOVARequirement(NOVA_HOST_ID);
    if (!requirement || peer.effectiveUserIdentifier == 0) return NO;
    [peer setCodeSigningRequirement:requirement];
    peer.exportedInterface = [NSXPCInterface interfaceWithProtocol:@protocol(NOVAFilterPolicy)];
    peer.exportedObject = self;
    // Do not create/replace a lease before the first authenticated message arrives.
    __weak NSXPCConnection *weakPeer = peer;
    NSNumber *uid = @(peer.effectiveUserIdentifier);
    peer.invalidationHandler = ^{
        @synchronized (self) {
            if (self->_leases[uid].owner == weakPeer) [self->_leases removeObjectForKey:uid];
        }
        [self revokeExpired];
    };
    [peer resume];
    return YES;
}
- (NEFilterNewFlowVerdict *)handleNewFlow:(NEFilterFlow *)flow {
    if (![flow isKindOfClass:NEFilterSocketFlow.class]) return NEFilterNewFlowVerdict.allowVerdict;
    BOOL knownTargetPath = NO;
    NOVATrackedFlow *tracked = [NOVATrackedFlow new];
    tracked.flow = (NEFilterSocketFlow *)flow;
    for (NSData *data in @[flow.sourceAppAuditToken ?: NSData.data, flow.sourceProcessAuditToken ?: NSData.data]) {
        if (data.length != sizeof(audit_token_t)) continue;
        audit_token_t source;
        [data getBytes:&source length:sizeof(source)];
        char rawPath[PROC_PIDPATHINFO_MAXSIZE] = {0};
        if (proc_pidpath_audittoken(&source, rawPath, sizeof(rawPath)) > 0) {
            NSString *path = [NSString stringWithUTF8String:rawPath];
            NSString *name = path.lastPathComponent.lowercaseString;
            knownTargetPath |= [name isEqual:@"codex"] || [name isEqual:@"claude"] ||
                [path containsString:@"/.local/share/claude/versions/"] ||
                [path containsString:@"/Claude.app/Contents/"] || [path containsString:@"/Codex.app/Contents/"] ||
                [path containsString:@"/ChatGPT.app/Contents/"];
        }
        SecCodeRef code = NULL;
        NSDictionary *attributes = @{(__bridge NSString *)kSecGuestAttributeAudit:data};
        if (SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes, kSecCSDefaultFlags, &code) != errSecSuccess) continue;
        NSDictionary *info = NOVASigningInfo(code);
        CFRelease(code);
        NSString *identifier = info[(__bridge NSString *)kSecCodeInfoIdentifier];
        if (!identifier.length) continue;
        tracked.family = NOVAFamily(info[(__bridge NSString *)kSecCodeInfoTeamIdentifier], identifier);
        if (tracked.family) {
            audit_token_t token;
            [data getBytes:&token length:sizeof(token)];
            tracked.uid = audit_token_to_euid(token);
            break;
        }
    }
    if (!tracked.family) return knownTargetPath ? NEFilterNewFlowVerdict.dropVerdict : NEFilterNewFlowVerdict.allowVerdict;
    return [self beginTracking:tracked];
}
- (NEFilterNewFlowVerdict *)beginTracking:(NOVATrackedFlow *)tracked {
    NEFilterFlow *flow = tracked.flow;
    @synchronized (self) {
        if (![self permits:tracked]) return NEFilterNewFlowVerdict.dropVerdict;
        _flows[flow.identifier] = tracked;
    }
    NEFilterNewFlowVerdict *v = [NEFilterNewFlowVerdict filterDataVerdictWithFilterInbound:YES peekInboundBytes:1 filterOutbound:YES peekOutboundBytes:1];
    v.shouldReport = YES;
    return v;
}
- (NEFilterDataVerdict *)dataFor:(NEFilterFlow *)flow length:(NSUInteger)length {
    @synchronized (self) {
        NOVATrackedFlow *tracked = _flows[flow.identifier];
        if (!tracked || ![self permits:tracked]) return NEFilterDataVerdict.dropVerdict;
        return [NEFilterDataVerdict dataVerdictWithPassBytes:length peekBytes:1];
    }
}
- (void)handleReport:(NEFilterReport *)report {
    if (report.event == NEFilterReportEventFlowClosed) @synchronized(self) { [_flows removeObjectForKey:report.flow.identifier]; }
}
@end
@interface NOVAFilterProvider : NEFilterDataProvider
@end
@implementation NOVAFilterProvider {
    NOVAFlowGate *_gate;
    NSXPCListener *_listener;
    dispatch_source_t _expiry;
}
- (void)startFilterWithCompletionHandler:(void (^)(NSError *))completion {
    NSString *service = NSBundle.mainBundle.infoDictionary[@"NetworkExtension"][@"NEMachServiceName"];
    if (!service.length) { completion([NSError errorWithDomain:@"NOVAGuard" code:1 userInfo:nil]); return; }
    _gate = [NOVAFlowGate new];
    __weak NOVAFilterProvider *weakProvider = self;
    _gate.onDrop = ^(NEFilterSocketFlow *flow) {
        [weakProvider updateFlow:flow usingVerdict:NEFilterDataVerdict.dropVerdict forDirection:NETrafficDirectionAny];
    };
    _listener = [[NSXPCListener alloc] initWithMachServiceName:service];
    _listener.delegate = _gate;
    [_listener resume];
    _expiry = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0,
        dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0));
    dispatch_source_set_timer(_expiry, DISPATCH_TIME_NOW, 100*NSEC_PER_MSEC, 10*NSEC_PER_MSEC);
    dispatch_source_set_event_handler(_expiry, ^{ [self->_gate revokeExpired]; });
    dispatch_resume(_expiry);
    NSMutableArray *rules = [NSMutableArray array];
    // Apple's default filter action always exempts loopback, even with FilterData.
    for (NSString *address in @[@"127.0.0.0", @"::1", @"::ffff:127.0.0.0"]) {
        NSUInteger prefix = [address isEqual:@"::1"] ? 128 : ([address hasPrefix:@":"] ? 104 : 8);
        NWHostEndpoint *ep = [NWHostEndpoint endpointWithHostname:address port:@"0"];
        NENetworkRule *rule = [[NENetworkRule alloc] initWithRemoteNetwork:ep remotePrefix:prefix
            localNetwork:nil localPrefix:0 protocol:NENetworkRuleProtocolAny direction:NETrafficDirectionOutbound];
        [rules addObject:[[NEFilterRule alloc] initWithNetworkRule:rule action:NEFilterActionFilterData]];
    }
    [self applySettings:[[NEFilterSettings alloc] initWithRules:rules defaultAction:NEFilterActionFilterData]
        completionHandler:^(NSError *error) {
            if (error) [self stopMonitoring];
            completion(error);
        }];
}
- (void)stopMonitoring {
    @synchronized(self) {
        [_gate stop];
        [_listener invalidate]; _listener = nil;
        if (_expiry) { dispatch_source_cancel(_expiry); _expiry = nil; }
    }
}
- (void)stopFilterWithReason:(NEProviderStopReason)reason completionHandler:(void (^)(void))completion {
    [self stopMonitoring];
    completion();
}
- (NEFilterNewFlowVerdict *)handleNewFlow:(NEFilterFlow *)flow {
    return [_gate handleNewFlow:flow] ?: NEFilterNewFlowVerdict.dropVerdict;
}
- (void)handleReport:(NEFilterReport *)report { [_gate handleReport:report]; }
- (NEFilterDataVerdict *)handleInboundDataFromFlow:(NEFilterFlow *)flow readBytesStartOffset:(NSUInteger)o readBytes:(NSData *)d {
    return [_gate dataFor:flow length:d.length] ?: NEFilterDataVerdict.dropVerdict;
}
- (NEFilterDataVerdict *)handleOutboundDataFromFlow:(NEFilterFlow *)flow readBytesStartOffset:(NSUInteger)o readBytes:(NSData *)d {
    return [_gate dataFor:flow length:d.length] ?: NEFilterDataVerdict.dropVerdict;
}
@end

#ifndef NOVA_FILTER_TEST
int main(void) {
    @autoreleasepool { [NEProvider startSystemExtensionMode]; }
    dispatch_main();
}


#endif
