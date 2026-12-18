#include "bindings/bindings.h"
#include "PushBridge.h"

int main(int argc, char * argv[]) {
	keel_push_install_delegate();
	ffi::start_app();
	return 0;
}
