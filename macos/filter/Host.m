#import <AppKit/AppKit.h>
#import <NetworkExtension/NetworkExtension.h>
#import <SystemExtensions/SystemExtensions.h>
#import <SystemConfiguration/SystemConfiguration.h>
#import "Policy.h"

static NSBundle *filterBundle(void) {
    NSURL *url = [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:
        @"Contents/Library/SystemExtensions/cc.cdkai.nova.guard.filter.systemextension"];
    return [NSBundle bundleWithURL:url];
}
int nova_filter_available(void) {
    if (@available(macOS 13, *)) return [filterBundle().bundleIdentifier isEqual:NOVA_FILTER_ID];
    return 0;
}

@interface NOVAFilterInstaller : NSObject <OSSystemExtensionRequestDelegate>
@end
static NOVAFilterInstaller *installer;
static void notice(NSString *text) {
    dispatch_async(dispatch_get_main_queue(), ^{
        NSAlert *a = [NSAlert new]; a.messageText = @"NOVA 系统网络过滤"; a.informativeText = text;
        [a addButtonWithTitle:@"好"]; [a runModal];
    });
}
@implementation NOVAFilterInstaller
- (void)requestNeedsUserApproval:(OSSystemExtensionRequest *)request {
    notice(@"请在系统设置中允许 NOVA Guard 的网络扩展，然后按 macOS 提示允许内容过滤。");
}
- (OSSystemExtensionReplacementAction)request:(OSSystemExtensionRequest *)r actionForReplacingExtension:(OSSystemExtensionProperties *)old withExtension:(OSSystemExtensionProperties *)new {
    return [new.bundleVersion compare:old.bundleVersion options:NSNumericSearch] == NSOrderedAscending
        ? OSSystemExtensionReplacementActionCancel : OSSystemExtensionReplacementActionReplace;
}
- (void)request:(OSSystemExtensionRequest *)request didFailWithError:(NSError *)error { notice(error.localizedDescription); }
- (void)request:(OSSystemExtensionRequest *)r didFinishWithResult:(OSSystemExtensionRequestResult)result {
    if (result != OSSystemExtensionRequestCompleted) { notice(@"系统要求重新启动 Mac 才能完成扩展激活。"); return; }
    NEFilterManager *manager = NEFilterManager.sharedManager;
    [manager loadFromPreferencesWithCompletionHandler:^(NSError *error) {
        if (error) { notice(error.localizedDescription); return; }
        NEFilterProviderConfiguration *config = manager.providerConfiguration ?: [NEFilterProviderConfiguration new];
        if (config.filterDataProviderBundleIdentifier && ![config.filterDataProviderBundleIdentifier isEqual:NOVA_FILTER_ID]) {
            notice(@"当前过滤配置属于其他扩展，请先检查系统网络设置。"); return;
        }
        config.filterDataProviderBundleIdentifier = NOVA_FILTER_ID;
        config.filterSockets = YES;
        config.filterPackets = NO;
        manager.providerConfiguration = config;
        manager.localizedDescription = @"NOVA Guard · Claude / Codex";
        manager.enabled = YES;
        [manager saveToPreferencesWithCompletionHandler:^(NSError *e) {
            notice(e ? e.localizedDescription : @"过滤配置已保存。请在熔断页查看过滤器连接状态。");
        }];
    }];
}
@end
void nova_filter_enable(void) {
    if (!nova_filter_available()) { notice(@"此安装包没有已签发的网络过滤扩展。"); return; }
    NSAlert *confirm = [NSAlert new];
    confirm.messageText = @"启用 Claude 和 Codex 的系统网络过滤？";
    confirm.informativeText = @"两个客户端都需要已核验的系统代理和固定出口 IP。缺少核验或退出 NOVA 时，过滤器会阻止它们传输数据。可在本页停用过滤。";
    [confirm addButtonWithTitle:@"启用"]; [confirm addButtonWithTitle:@"取消"];
    if ([confirm runModal] != NSAlertFirstButtonReturn) return;
    installer = [NOVAFilterInstaller new];
    OSSystemExtensionRequest *r = [OSSystemExtensionRequest activationRequestForExtension:NOVA_FILTER_ID queue:dispatch_get_main_queue()];
    r.delegate = installer;
    [OSSystemExtensionManager.sharedManager submitRequest:r];
}

void nova_filter_disable(void) {
    NEFilterManager *manager = NEFilterManager.sharedManager;
    [manager loadFromPreferencesWithCompletionHandler:^(NSError *e) {
        if (e) { notice(e.localizedDescription); return; }
        if (!manager.enabled || ![manager.providerConfiguration.filterDataProviderBundleIdentifier isEqual:NOVA_FILTER_ID]) {
            notice(@"NOVA 过滤配置当前未启用。"); return;
        }
        manager.enabled = NO;
        [manager saveToPreferencesWithCompletionHandler:^(NSError *err){
            notice(err ? err.localizedDescription : @"已停用 NOVA 系统网络过滤。");
        }];
    }];
}

static NSXPCConnection *connection;
static SCDynamicStoreRef store;
static unsigned long long routeEpoch;
static BOOL online;
static BOOL observing;
static BOOL subscribed;
static void routeChanged(SCDynamicStoreRef s, CFArrayRef keys, void *ctx) {
    @synchronized (NOVAFilterInstaller.class) {
        ++routeEpoch;
        if (connection) {
            id<NOVAFilterPolicy> peer = [connection remoteObjectProxyWithErrorHandler:^(NSError *e) {}];
            [peer applyMask:0 proxyHost:@"" port:0 deadline:NOVAClock()+1 reply:^(BOOL ok) {}];
        }
    }
}
static BOOL observe(void) {
    if (observing) return YES;
    store = SCDynamicStoreCreate(NULL, CFSTR("NOVA Guard filter route"), routeChanged, NULL);
    if (!store) return NO;
    NSArray *keys = @[@"State:/Network/Global/Proxies",@"State:/Network/Global/IPv4",@"State:/Network/Global/IPv6"];
    NSArray *patterns = @[@"State:/Network/Interface/.*/Link",@"State:/Network/Service/.*/(IPv4|IPv6|Proxies)"];
    observing = SCDynamicStoreSetNotificationKeys(store,(__bridge CFArrayRef)keys,(__bridge CFArrayRef)patterns)
        && SCDynamicStoreSetDispatchQueue(store,dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0));
    if (!observing) { CFRelease(store); store = NULL; }
    if (observing && !subscribed) {
        subscribed = YES;
        for (NSString *name in @[NSWorkspaceWillSleepNotification, NSWorkspaceDidWakeNotification])
            [NSWorkspace.sharedWorkspace.notificationCenter addObserverForName:name object:nil queue:nil
                usingBlock:^(NSNotification *note){ routeChanged(NULL,NULL,NULL); }];
    }
    return observing;
}
unsigned long long nova_filter_route(void) {
    @autoreleasepool { @synchronized(NOVAFilterInstaller.class) { return observe() ? routeEpoch + 1 : 0; } }
}
int nova_filter_online(void) { @synchronized(NOVAFilterInstaller.class) { return online; } }
// The deadline is generated before the policy read. A delayed IPC grant expires in transit.
double nova_filter_clock(void) { return NOVAClock(); }
void nova_filter_publish(unsigned mask, const char *host, unsigned port, unsigned long long epoch, double deadline) {
    @autoreleasepool { if (@available(macOS 13, *)) { @synchronized(NOVAFilterInstaller.class) {
        if (!connection) {
            NSString *service = filterBundle().infoDictionary[@"NetworkExtension"][@"NEMachServiceName"];
            NSString *requirement = NOVARequirement(NOVA_FILTER_ID);
            if (!service.length || !requirement) return;
            NSXPCConnection *c = [[NSXPCConnection alloc] initWithMachServiceName:service options:NSXPCConnectionPrivileged];
            [c setCodeSigningRequirement:requirement];
            c.remoteObjectInterface = [NSXPCInterface interfaceWithProtocol:@protocol(NOVAFilterPolicy)];
            __weak NSXPCConnection *weak = c;
            c.invalidationHandler = ^{
                @synchronized(NOVAFilterInstaller.class) {
                    if (connection == weak) { connection = nil; online = NO; }
                }
            };
            c.interruptionHandler = ^{ [weak invalidate]; };
            connection = c;
            [c resume];
        }
        NSXPCConnection *c = connection;
        id<NOVAFilterPolicy> peer = [c remoteObjectProxyWithErrorHandler:^(NSError *e){ [c invalidate]; }];
        if (!observing || !epoch || epoch != routeEpoch + 1) mask = 0;
        [peer applyMask:mask proxyHost:[NSString stringWithUTF8String:host] port:port deadline:deadline reply:^(BOOL ok) {
            @synchronized(NOVAFilterInstaller.class) { if (connection == c) online = ok; }
        }];
    }}}
}

