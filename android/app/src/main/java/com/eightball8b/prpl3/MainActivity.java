package com.eightball8b.prpl3;

import android.graphics.Color;
import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import androidx.activity.SystemBarStyle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        int appBackground = Color.rgb(8, 8, 13);
        EdgeToEdge.enable(
                this,
                SystemBarStyle.dark(appBackground),
                SystemBarStyle.dark(appBackground)
        );
    }
}
