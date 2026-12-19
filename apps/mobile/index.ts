import { registerRootComponent } from "expo";
import App from "./app/App";
import { listenAnswers, setupCategories } from "./app/notifications";

// 锁屏审批的按钮：越早挂上越好（App 在后台被叫醒时也要接得到）
void setupCategories();
listenAnswers();
registerRootComponent(App);
