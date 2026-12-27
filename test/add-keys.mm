#import <AppKit/AppKit.h>
#include <node_api.h>

// Private test process only. No global posting or system keyboard changes.
static napi_value sendKey(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value args[3]; size_t count=3, bytes=0; void *buffer=nullptr;
    int32_t n=0,mode=0;
    napi_get_cb_info(env,info,&count,args,nullptr,nullptr);
    if(count!=3 || napi_get_buffer_info(env,args[0],&buffer,&bytes)!=napi_ok || bytes!=sizeof(void*) ||
       napi_get_value_int32(env,args[1],&n)!=napi_ok || n<1 || n>6 ||
       napi_get_value_int32(env,args[2],&mode)!=napi_ok || ![NSThread isMainThread]){
      napi_throw_error(env,nullptr,"Invalid native test event");return nullptr;
    }
    NSWindow *win=(*(NSView **)buffer).window;
    if(!win){napi_throw_error(env,nullptr,"No test window");return nullptr;}
    const unsigned short codes[]={0x12,0x13,0x14,0x15,0x17,0x16};
    NSEventModifierFlags mods=NSEventModifierFlagCommand|NSEventModifierFlagOption;
    if(mode==1) mods=0;
    if(mode==2) mods=NSEventModifierFlagOption;
    if(mode==3) mods|=NSEventModifierFlagShift;
    if(mode==4) mods|=NSEventModifierFlagControl;
    if(mode==6) mods|=NSEventModifierFlagCapsLock;
    NSString *digit=[NSString stringWithFormat:@"%d",n];
    NSString *symbol=[@"¡™£¢∞§" substringWithRange:NSMakeRange(n-1,1)];
    for(int i=0;i<2;i++){
      NSEvent *e=[NSEvent keyEventWithType:i?NSEventTypeKeyUp:NSEventTypeKeyDown location:NSZeroPoint
        modifierFlags:mods timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:win.windowNumber
        context:nil characters:mode==1?digit:symbol charactersIgnoringModifiers:digit isARepeat:mode==5&&!i keyCode:codes[n-1]];
      [NSApp sendEvent:e];
    }
    return nullptr;
  }
}
NAPI_MODULE_INIT(){napi_value fn;napi_create_function(env,"sendKey",NAPI_AUTO_LENGTH,sendKey,nullptr,&fn);return fn;}
