#import <AppKit/AppKit.h>
#include <node_api.h>
static NSMenuItem *findItem(NSMenu *menu) {
  for(NSMenuItem *i in menu.itemArray) {
    if([i.title isEqualToString:@"Scanlines"]) return i;
    if(i.submenu){NSMenuItem *hit=findItem(i.submenu); if(hit)return hit;}
  }
  return nil;
}
static napi_value check(napi_env env,napi_callback_info info){
 @autoreleasepool {
  if(![NSThread isMainThread] || !NSApp.mainMenu){
    napi_throw_error(env,nullptr,"No main thread or menu");return nullptr;
  }
  size_t n=1; napi_value arg; int32_t step=0;
  napi_get_cb_info(env,info,&n,&arg,nullptr,nullptr);
  napi_get_value_int32(env,arg,&step);
  NSMenuItem *i=findItem(NSApp.mainMenu);
  NSEventModifierFlags mask=NSEventModifierFlagCommand|NSEventModifierFlagShift;
  NSMutableDictionary *r=[@{@"itemFound":@(i!=nil),@"keyWindow":NSApp.keyWindow.title ?: @"",@"active":@(NSApp.isActive),@"expectedMask":@(mask)} mutableCopy];
  if(i)r[@"item"]=@{@"title":i.title,@"menu":i.menu.title,@"keyEquivalent":i.keyEquivalent,@"keyEquivalentModifierMask":@(i.keyEquivalentModifierMask),@"hex":[NSString stringWithFormat:@"0x%lx",(unsigned long)i.keyEquivalentModifierMask],@"enabled":@(i.isEnabled),@"hidden":@(i.isHidden),@"hiddenOrHasHiddenAncestor":@(i.isHiddenOrHasHiddenAncestor)};
  if(step==2 && !NSApp.keyWindow)r[@"skipped"]=@"No key window"; else if(step){
    NSEvent *e=[NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint modifierFlags:mask timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:NSApp.keyWindow.windowNumber context:nil characters:@"L" charactersIgnoringModifiers:step==1?@"l":@"L" isARepeat:NO keyCode:37];
    r[@"receiver"]=step==1?@"NSApp.mainMenu":@"NSApp.keyWindow";
    r[@"event"]=@{@"characters":e.characters,@"charactersIgnoringModifiers":e.charactersIgnoringModifiers,@"keyCode":@(e.keyCode),@"flags":@(e.modifierFlags)};
    BOOL ok=step==1?[NSApp.mainMenu performKeyEquivalent:e]:[NSApp.keyWindow performKeyEquivalent:e];
    r[@"handled"]=@(ok);
  }
  NSData *json=[NSJSONSerialization dataWithJSONObject:r options:0 error:nil];
  napi_value out;napi_create_string_utf8(env,(const char*)json.bytes,json.length,&out);return out;
 }
}
NAPI_MODULE_INIT(){napi_value fn;napi_create_function(env,"check",NAPI_AUTO_LENGTH,check,nullptr,&fn);return fn;}
