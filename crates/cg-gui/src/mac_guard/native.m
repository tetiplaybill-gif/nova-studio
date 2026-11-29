#import <AppKit/AppKit.h>
#import <UserNotifications/UserNotifications.h>
#import <Carbon/Carbon.h>
#import <os/log.h>
#include <stdbool.h>
#include <time.h>
#include <sys/stat.h>
#include <stdio.h>
#include <unistd.h>
#include <errno.h>
typedef void (*NovaMenuCallback)(int);
static NSStatusItem *statusItem;
static NSMenu *commands;
static void (*vaultAction)(const char *);
@interface NovaMenuHandler : NSObject <UNUserNotificationCenterDelegate>
@property(nonatomic, assign) NovaMenuCallback callback;
- (void)performAction:(NSMenuItem *)item;
@end
@implementation NovaMenuHandler
- (void)performAction:(NSMenuItem *)item {
    if (item.representedObject && vaultAction) { vaultAction([item.representedObject UTF8String]); return; }
    if (_callback) _callback((int)item.tag);
}
- (void)statusAction:(id)sender {
    NSEvent *event=NSApp.currentEvent;
    if (event.type==NSEventTypeRightMouseUp || (event.modifierFlags & NSEventModifierFlagControl)) {
        [commands popUpMenuPositioningItem:nil atLocation:NSMakePoint(0,-2) inView:statusItem.button];
    } else if (_callback) {
        if (event.clickCount==2) { [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(singleClick) object:nil]; _callback(1); }
        else if (event.clickCount<2) [self performSelector:@selector(singleClick) withObject:nil afterDelay:NSEvent.doubleClickInterval];
    }
}
- (void)singleClick { if (_callback) _callback(2); }
- (void)userNotificationCenter:(UNUserNotificationCenter *)center willPresentNotification:(UNNotification *)notification withCompletionHandler:(void (^)(UNNotificationPresentationOptions))done {
    done(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList);
}
@end

static NovaMenuHandler *handler;
static BOOL isBundle(void) { return [NSBundle.mainBundle.bundlePath.pathExtension isEqualToString:@"app"]; }

bool nova_is_preview_bundle(void) {
    @autoreleasepool { return [NSBundle.mainBundle.bundleIdentifier isEqualToString:@"cc.cdkai.nova.guard.preview"]; }
}
static NSMenuItem *actionItem(NSMenu *menu, NSString *label, NSInteger tag) {
    NSMenuItem *entry=[menu addItemWithTitle:label action:@selector(performAction:) keyEquivalent:@""];
    entry.target=handler; entry.tag=tag; return entry;
}
static NSString *stringArg(const char *text) {return text?[NSString stringWithUTF8String:text]:@"";}
void nova_mac_menu(NovaMenuCallback callback, void (*vault)(const char *)) {
    if (statusItem || !isBundle()) return;
    // A guard lives in the menu bar; App Nap would otherwise stretch its status polling
    // to tens of seconds whenever the window is hidden or behind other apps.
    static id activity;
    activity=[NSProcessInfo.processInfo beginActivityWithOptions:NSActivityUserInitiatedAllowingIdleSystemSleep
                                                          reason:@"NOVA Guard keeps protection status current"];
    handler=[NovaMenuHandler new]; handler.callback=callback; vaultAction=vault;
    UNUserNotificationCenter.currentNotificationCenter.delegate=handler;
    statusItem=[NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
    NSImage *icon=[NSImage imageWithSystemSymbolName:@"shield" accessibilityDescription:@"NOVA Guard"];
    if(icon) statusItem.button.image=icon; else statusItem.button.title=@"NOVA";
    statusItem.button.toolTip=@"NOVA Guard";
    statusItem.button.target=handler;statusItem.button.action=@selector(statusAction:);
    [statusItem.button sendActionOn:NSEventMaskLeftMouseUp|NSEventMaskRightMouseUp];
    commands=[NSMenu new]; commands.autoenablesItems=NO;
    actionItem(commands,@"打开主控制台",1);actionItem(commands,@"显示 / 隐藏快捷 HUD",2);
    [commands addItem:NSMenuItem.separatorItem];
    actionItem(commands,@"立即重检出口",3);actionItem(commands,@"暂停保护 30 分钟",4);
    actionItem(commands,@"一键清孤儿进程",5);
    actionItem(commands,@"紧急封锁（退出受管客户端）",6);
    [commands addItem:NSMenuItem.separatorItem];
    actionItem(commands,@"仅退出托盘界面",7);actionItem(commands,@"安全撤防并退出",8);
}
void nova_tray_status(bool paused,const char *tip){
    if(!statusItem)return;
    statusItem.button.toolTip=stringArg(tip);
    [commands itemWithTag:4].title=paused?@"恢复守护检测":@"暂停保护 30 分钟";
}
void nova_tray_vaults(const char *json){
    if(!commands)return;
    NSString *str=stringArg(json); static NSString *prev;
    if([prev isEqualToString:str])return;prev=[str copy];
    NSMenuItem *old=[commands itemWithTag:9];if(old)[commands removeItem:old];
    NSArray *list=[NSJSONSerialization JSONObjectWithData:[str dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    if(![list isKindOfClass:NSArray.class]||list.count==0)return;
    NSMenu *sub=[NSMenu new];sub.autoenablesItems=NO;
    for (NSDictionary *item in list) {
        NSMenuItem *row=actionItem(sub,item[@"label"],0);
        row.representedObject=item[@"id"];row.enabled=[item[@"enabled"] boolValue];
    }
    NSMenuItem *menu=[[NSMenuItem alloc] initWithTitle:@"多账号隔离仓 · 一键启动" action:nil keyEquivalent:@""];
    menu.tag=9; menu.submenu=sub;[commands insertItem:menu atIndex:2];
}
void nova_notice_text(const char *title,const char *body){
    if(!statusItem)return;
    NSString *t=stringArg(title), *b=stringArg(body);
    UNUserNotificationCenter *center=UNUserNotificationCenter.currentNotificationCenter;
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings){
        if(settings.authorizationStatus!=UNAuthorizationStatusAuthorized && settings.authorizationStatus!=UNAuthorizationStatusProvisional)return;
        UNMutableNotificationContent *content=[UNMutableNotificationContent new];content.title=t;content.body=b;
        [center addNotificationRequest:[UNNotificationRequest requestWithIdentifier:NSUUID.UUID.UUIDString content:content trigger:nil] withCompletionHandler:^(NSError *error) {
            if (error) os_log_error(OS_LOG_DEFAULT,"NOVA notification scheduling failed (code %ld)",(long)error.code);
        }];
    }];
}
static EventHotKeyRef hotkeys[2];
static OSStatus hotkeyHandler(EventHandlerCallRef next,EventRef event,void *unused){
    EventHotKeyID key={0};
    if(GetEventParameter(event,kEventParamDirectObject,typeEventHotKeyID,NULL,sizeof(key),NULL,&key)!=noErr || key.signature!='NVGD')return eventNotHandledErr;
    if(handler.callback)handler.callback(key.id==1?6:2);
    return noErr;
}
int nova_tray_hotkeys(bool enabled,int pkey,int pmods,int hkey,int hmods,const char *panicLabel) {
    static EventHandlerRef listener;
    if(!commands)return 0;
    NSString *label=stringArg(panicLabel);
    NSMenuItem *panic=[commands itemWithTag:6];
    panic.title=(enabled&&label.length)?[NSString stringWithFormat:@"紧急封锁：退出受管客户端 (%@)",label]:@"紧急封锁（退出受管客户端）";
    static int previous[5]={-2,0,0,0,0},result;
    int input[5]={enabled,pkey,pmods,hkey,hmods};
    if(memcmp(previous,input,sizeof(input))==0)return result;
    memcpy(previous,input,sizeof(input));result=0;
    for(int i=0;i<2;i++){if(hotkeys[i])UnregisterEventHotKey(hotkeys[i]);hotkeys[i]=NULL;}
    if(!enabled)return 0;
    if(!listener){EventTypeSpec type={kEventClassKeyboard,kEventHotKeyPressed};if(InstallApplicationEventHandler(&hotkeyHandler,1,&type,NULL,&listener)!=noErr)return 0;}
    for(int i=0;i<2;i++){
        int code=i?hkey:pkey,mods=i?hmods:pmods;if(code<0||mods==0)continue;
        EventHotKeyID id={'NVGD',(UInt32)(i+1)};
        if(RegisterEventHotKey(code,mods,id,GetApplicationEventTarget(),0,&hotkeys[i])==noErr)result|=1<<i;
    }
    return result;
}

// Run from a background executor in response to an explicit notification control.
// The GPUI thread stays available while the user answers the system prompt.
static int notificationDelivery(UNNotificationSettings *s) {
    if (s.authorizationStatus == UNAuthorizationStatusNotDetermined) return 4;
    if (s.authorizationStatus != UNAuthorizationStatusAuthorized &&
        s.authorizationStatus != UNAuthorizationStatusProvisional) return 0;
    if (s.authorizationStatus == UNAuthorizationStatusAuthorized &&
        s.alertSetting == UNNotificationSettingEnabled && s.alertStyle != UNAlertStyleNone) return 1;
    return s.notificationCenterSetting == UNNotificationSettingEnabled ? 2 : 3;
}

int nova_notification_access(bool request) {
    @autoreleasepool {
        if (!isBundle()) return -1;
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block int result = -1;
        [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
            if (request && settings.authorizationStatus == UNAuthorizationStatusNotDetermined) {
                [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound
                                      completionHandler:^(BOOL granted, NSError *error) {
                    if (error || !granted) {
                        result = error ? -1 : 0;
                        dispatch_semaphore_signal(done);
                        return;
                    }
                    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *updated) {
                        result = notificationDelivery(updated);
                        dispatch_semaphore_signal(done);
                    }];
                }];
            } else {
                result = notificationDelivery(settings);
                dispatch_semaphore_signal(done);
            }
        }];
        if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 120 * NSEC_PER_SEC))) return -2;
        return result;
    }
}

bool nova_file_is_package(const char *path) {
    @autoreleasepool { return [NSWorkspace.sharedWorkspace isFilePackageAtPath:stringArg(path)]; }
}

// A Finder bookmark opens only the selected directory. Publish without ever
// replacing an existing user file, including if two requests race.
static BOOL existingWorkspaceAlias(NSURL *dest, NSURL *target) {
    struct stat st;
    if (lstat(dest.fileSystemRepresentation, &st) || !S_ISREG(st.st_mode)) return NO;
    NSNumber *isAlias = nil;
    if (![dest getResourceValue:&isAlias forKey:NSURLIsAliasFileKey error:nil] || !isAlias.boolValue) return NO;
    NSURL *resolved = [NSURL URLByResolvingAliasFileAtURL:dest
        options:NSURLBookmarkResolutionWithoutUI | NSURLBookmarkResolutionWithoutMounting error:nil];
    return [resolved.URLByResolvingSymlinksInPath.path isEqualToString:target.URLByResolvingSymlinksInPath.path];
}

int nova_workspace_alias(const char *source, const char *outputDir) {
    @autoreleasepool {
        NSString *dir = outputDir ? stringArg(outputDir) :
            NSSearchPathForDirectoriesInDomains(NSDesktopDirectory, NSUserDomainMask, YES).firstObject;
        NSString *path = stringArg(source);
        if (!dir.length || !path.length) return -1;
        NSURL *target = [NSURL fileURLWithPath:path isDirectory:YES];
        NSString *name = [NSString stringWithFormat:@"NOVA - %@", target.lastPathComponent];
        NSURL *dest = [NSURL fileURLWithPath:[dir stringByAppendingPathComponent:name]];
        struct stat st;
        if (!lstat(dest.fileSystemRepresentation, &st))
            return existingWorkspaceAlias(dest, target) ? 0 : 1;
        if (errno != ENOENT) return -1;
        NSData *data = [target bookmarkDataWithOptions:NSURLBookmarkCreationSuitableForBookmarkFile
            includingResourceValuesForKeys:nil relativeToURL:nil error:nil];
        if (!data) return -1;
        NSString *tmpDir = [dir stringByAppendingPathComponent:
            [@".nova-alias-" stringByAppendingString:NSUUID.UUID.UUIDString]];
        if (mkdir(tmpDir.fileSystemRepresentation, 0700)) return -1;
        NSURL *tmp = [NSURL fileURLWithPath:[tmpDir stringByAppendingPathComponent:@"alias"]];
        int result = -1;
        if ([NSURL writeBookmarkData:data toURL:tmp options:0 error:nil]) {
            if (renamex_np(tmp.fileSystemRepresentation, dest.fileSystemRepresentation, RENAME_EXCL) == 0) result = 0;
            else if (errno == EEXIST) result = existingWorkspaceAlias(dest,target) ? 0 : 1;
        }
        unlink(tmp.fileSystemRepresentation);
        rmdir(tmpDir.fileSystemRepresentation);
        return result;
    }
}
